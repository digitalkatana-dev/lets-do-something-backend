const { Router } = require('express');
const { model, isValidObjectId } = require('mongoose');
const { config } = require('dotenv');
const sgMail = require('@sendgrid/mail');
const dayjs = require('dayjs');
const isSameOrAfter = require('dayjs/plugin/isSameOrAfter');
const isSameOrBefore = require('dayjs/plugin/isSameOrBefore');
const {
  isEmail,
  isPhone,
  validateEvent,
  validateRsvp,
} = require('../util/validators');
const { authorize, protect } = require('../permissions');
const {
  getCurrentEvents,
  resolveGuest,
  matchesGuest,
  buildInviteCopy,
  sendInvite,
} = require('../util/helpers');
const Event = model('Event');
const Profile = model('Profile');
const Notification = model('Notification');
const router = Router();

// Loads the event named in the request body so policies can check its attributes
// (createdBy, isPublic, invitedGuests...). Missing/invalid id -> null -> 404.
const eventFromBody = (field) => async (req) => {
  const id = req?.body?.[field];
  return isValidObjectId(id) ? Event.findById(id).lean() : null;
};

const eventFromParams = (param) => async (req) => {
  const id = req?.params?.[param];
  return isValidObjectId(id) ? Event.findById(id).lean() : null;
};

// Each guard = signed-in check + permission check (rules live in src/abac/policies.json)
const canRead = authorize('read', 'events', { anonymous: true });
const canCreate = protect('create', 'events');
const canUpdate = protect('update', 'events', {
  load: eventFromParams('eventId'),
});
const canManage = protect('update', 'events', {
  load: eventFromParams('eventId'),
});
const canRsvp = protect('rsvp', 'events', { load: eventFromParams('eventId') });
const canDelete = protect('delete', 'events', {
  load: eventFromParams('eventId'),
});
const canInvite = protect('create', 'invites');

dayjs.extend(isSameOrAfter);
dayjs.extend(isSameOrBefore);
config();

sgMail.setApiKey(process.env.SENDGRID_API_KEY);
const twilioClient = require('twilio')(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN,
);

// Create
router.post('/api/events', canCreate, async (req, res) => {
  const { firstName, lastName } = req?.profile;

  const { valid, errors } = validateEvent(req?.body);

  if (!valid) return res.status(400).json(errors);

  const { type, date, time, label, notes } = req?.body;
  // The host is always the signed-in user, never taken from the request body
  const createdBy = req?.profile?._id;
  const host = firstName + ' ' + lastName;

  const subject = `You've been invited to ${type.toLowerCase() === 'party' ? `a ${type}` : type.toLowerCase() === 'movies' ? `the ${type}` : type}!`;
  const smsMessage = `Let's Do Something: Great news! You've been invited to ${type.toLowerCase() === 'party' ? `a ${type}` : type.toLowerCase() === 'movies' ? `the ${type}` : type} on ${date} at ${dayjs(
    time,
  ).format(
    'h:mm a',
  )} by ${host}. Click here -> https://letsdosomething.net to RSVP!`;
  const emailOpener = `You've been invited to ${type.toLowerCase() === 'party' ? `a ${type}` : type.toLowerCase() === 'movies' ? `the ${type}` : type} on ${date} at ${dayjs(
    time,
  ).format('h:mm a')} by ${host}.`;

  try {
    const newEvent = new Event({ ...req?.body, createdBy });
    await newEvent?.save();

    req?.body?.invitedGuests?.forEach(async (item) => {
      const isUser = isValidObjectId(item._id);

      if (item.notify === 'sms') {
        await twilioClient.messages.create({
          body: smsMessage,
          from: process.env.TWILIO_NUMBER,
          to: `+1${item.phone}`,
        });
      } else if (item.notify === 'email') {
        const msg = {
          to: item.email,
          from: process.env.SG_BASE_EMAIL,
          subject: subject,
          html: `<div style="max-width: 800px; display: flex; flex-direction: column; text-align: center; border: 5px solid ${label};">
						<h3>${emailOpener}</h3> \n
						<h4>Notes from host: ${notes}</h4> \n
						<h3>Click <a href="https://letsdosomething.net" style="text-decoration: none; color: ${label}">here</a> to RSVP!</h3>
					</div>`,
        };

        await sgMail.send(msg);
      }

      if (isUser) {
        await Notification.insertNotification(
          item._id,
          createdBy,
          newEvent?.type,
          newEvent?.label,
          'invite',
        );
      }
    });

    const events = await Event.find({
      $or: [
        {
          isPublic: true,
        },
        {
          createdBy: req?.profile?._id,
        },
        {
          invitedGuests: req?.profile?._id,
        },
        {
          invitedGuests: req?.profile?.email,
        },
        {
          invitedGuests: req?.profile?.phone,
        },
      ],
    }).populate('createdBy');

    const currents = getCurrentEvents(events);

    const userProfile = await Profile.findOne({ _id: req?.profile._id })
      .populate('friends')
      .populate('myEvents')
      .populate('myMemories')
      .populate({ path: 'myEvents', populate: { path: 'createdBy' } })
      .populate('eventsAttending')
      .populate({ path: 'eventsAttending', populate: { path: 'createdBy' } });

    res.json({
      userProfile,
      events,
      currents,
      success: 'Event created successfully!',
    });
  } catch (err) {
    console.log('Create Event Error:  ', err);
    errors.message = 'Error creating event!';
    return res.status(400).json(errors);
  }
});

// Read
router.get('/api/events', canRead, async (req, res) => {
  let errors = {};
  const hasUser = req?.query?.user;
  const hasId = req?.query?.id;
  const hasDate = req?.query?.date;

  try {
    const users = await Profile.find({});
    let events;
    let current;
    let invited;

    if (hasId) {
      events = await Event.findById(hasId).populate('createdBy');
      if (!events) {
        errors.events = 'Error, event not found!';
        return res.status(404).json(errors);
      }

      invited = events.invitedGuests;
      // Replace invited guests' data if match found in userData
      invited.forEach((invitedGuest) => {
        const matchingUser = users.find(
          (user) =>
            user.email === invitedGuest._id || user.phone === invitedGuest._id,
        );

        if (matchingUser) {
          invitedGuest._id = matchingUser._id;
          invitedGuest.firstName = matchingUser.firstName;
          invitedGuest.lastName = matchingUser.lastName;
          invitedGuest.phone = matchingUser.phone;
          invitedGuest.email = matchingUser.email;
          invitedGuest.notify = matchingUser.notify;
          invitedGuest.profilePic = matchingUser.profilePic;
          // Update other properties accordingly
        }
      });

      events = await Event.findByIdAndUpdate(
        events._id,
        {
          $set: {
            invitedGuests: invited,
          },
        },
        {
          new: true,
        },
      ).populate('createdBy');

      res.json(events);
    } else if (hasUser) {
      const user = await Profile.findById(hasUser);

      if (!user) {
        errors.events = 'Error, user not found!';
        return res.status(404).json(errors);
      }

      events = await Event.find({
        $or: [
          {
            isPublic: true,
          },
          {
            createdBy: user?._id,
          },
          {
            invitedGuests: user?.id,
          },
          {
            invitedGuests: user?.email,
          },
          {
            invitedGuests: user?.phone,
          },
        ],
      })
        .populate('createdBy')
        .sort('date');

      for (const event of events) {
        invited = event.invitedGuests;

        for (const guest of invited) {
          const matchingUser = users.find(
            (user) => user.email === guest._id || user.phone === guest._id,
          );

          if (matchingUser) {
            guest._id = matchingUser._id;
            // Update other properties accordingly
          }
        }

        await Event.findByIdAndUpdate(event._id, {
          $set: {
            invitedGuests: invited,
          },
        });
      }

      current = getCurrentEvents(events);

      res.json({ events, current });
    } else if (hasDate) {
      const user = await Profile.findOne({ user: req?.user?._id });
      events = await Event.find({ date: hasDate })
        .populate('createdBy')
        .sort('time');

      if (user) {
        for (const event of events) {
          invited = event.invitedGuests;

          for (const guest of invited) {
            const matchingUser = users.find(
              (user) => user.email === guest._id || user.phone === guest._id,
            );

            if (matchingUser) {
              guest._id = matchingUser._id;
              // Update other properties accordingly
            }
          }

          await Event.findByIdAndUpdate(event._id, {
            $set: {
              invitedGuests: invited,
            },
          });
        }
      }

      res.json(events);
    } else {
      events = await Event.find({}).populate('createdBy').sort('date');

      for (const event of events) {
        let invited = event.invitedGuests;

        for (const guest of invited) {
          const matchingUser = users.find(
            (user) => user.email === guest || user.phone === guest,
          );

          if (matchingUser) {
            guest = matchingUser._id;
            // Update other properties accordingly
          }
        }

        await Event.findByIdAndUpdate(event._id, {
          $set: {
            invitedGuests: invited,
          },
        });
      }

      current = getCurrentEvents(events);

      res.json({ events, current });
    }
  } catch (err) {
    console.log(err);
    errors.events = 'Error getting events!';
    return res.status(400).json(errors);
  }
});

// Update
router.put('/api/events/:eventId/update', canUpdate, async (req, res) => {
  let errors = {};
  // The host of an event can't be changed through this route
  const { eventId } = req?.params;

  try {
    const updated = await Event.findByIdAndUpdate(
      eventId,
      {
        $set: req?.body,
      },
      {
        returnDocument: 'after',
      },
    ).populate('createdBy');

    if (!updated) {
      errors.message = 'Error, event not found!';
      return res.status(404).json(errors);
    }

    const events = await Event.find({
      $or: [
        {
          isPublic: true,
        },
        {
          createdBy: req?.profile?._id,
        },
        {
          invitedGuests: req?.profile?._id,
        },
        {
          invitedGuests: req?.profile?.email,
        },
        {
          invitedGuests: req?.profile?.phone,
        },
      ],
    }).populate('createdBy');

    const currents = getCurrentEvents(events);

    const userProfile = await Profile.findOne({ _id: req?.profile._id })
      .populate('friends')
      .populate('myEvents')
      .populate('myMemories')
      .populate({ path: 'myEvents', populate: { path: 'createdBy' } })
      .populate('eventsAttending')
      .populate({ path: 'eventsAttending', populate: { path: 'createdBy' } });

    res.json({
      userProfile,
      updated,
      events,
      currents,
      success: 'Event updated successfully!',
    });
  } catch (err) {
    errors.message = 'Error updating event!';
    return res.status(500).json(errors);
  }
});

// Add/Remove Guest
router.put('/api/events/:eventId/guests', canManage, async (req, res) => {
  let errors = {};

  const { eventId } = req?.params;
  const { guest } = req?.body;
  const event = await Event.findById(eventId);

  if (!event) {
    errors.event = 'Error, event not found!';
    return res.status(404).json(errors);
  }

  const guestData = await resolveGuest(guest);
  if (!guestData) {
    // Will need to trigger an RSVP/sign up email
    errors.event = 'User Not Found! Sign Up Now!';
    return res.status(404).json(errors);
  }

  const invited = event.invitedGuests;
  const alreadyInvited = invited?.includes(guest);
  const option = alreadyInvited ? '$pull' : '$push';
  const successMessage = `Guest ${option === '$pull' ? 'removed' : 'added'} successfully!`;
  const errorMessage = `Error ${option === '$pull' ? 'removing' : 'adding'} guest!`;

  try {
    const updated = await Event.findByIdAndUpdate(
      eventId,
      {
        [option]: { invitedGuests: guest },
      },
      {
        returnDocument: 'after',
      },
    ).populate('createdBy');

    const events = await Event.find({
      $or: [
        {
          isPublic: true,
        },
        {
          createdBy: req?.profile?._id,
        },
        {
          invitedGuests: req?.profile?._id,
        },
        {
          invitedGuests: req?.profile?.email,
        },
        {
          invitedGuests: req?.profile?.phone,
        },
      ],
    }).populate('createdBy');

    const currents = getCurrentEvents(events);

    const userProfile = await Profile.findOne({ _id: req?.profile._id })
      .populate('friends')
      .populate('myEvents')
      .populate('myMemories')
      .populate({ path: 'myEvents', populate: { path: 'createdBy' } })
      .populate('eventsAttending')
      .populate({ path: 'eventsAttending', populate: { path: 'createdBy' } });

    // if(!alreadyInvited) {
    //   const host = `${req?.profile.firstName} ${req?.profile.lastName}`;
    //   const copy = buildInviteCopy({...updated, host});

    //   await sendInvite(guestData, copy, {notes: updated.notes, eventLabel: updated.label});
    // }

    res.json({
      userProfile,
      updated,
      events,
      currents,
      success: successMessage,
    });
  } catch (err) {
    console.log('Add/Remove Guest Error: ', err);
    errors.message = errorMessage;
    return res.status(500).json(errors);
  }
});

// Add/Remove Attendee
router.put('/api/events/:eventId/rsvp', canRsvp, async (req, res) => {
  const { valid, errors } = validateRsvp(req?.body);
  if (!valid) return res.status(400).json(errors);

  const { eventId } = req?.params;
  const user = req?.profile;
  const event = await Event.findById(eventId).populate('createdBy');

  if (!event) {
    errors.events = 'Error, event not found!';
    return res.status(404).json(errors);
  }

  try {
    // ObjectIds can't be compared with ===, so compare as strings
    const isAttending = event.attendees.some(
      (item) => String(item._id) === String(user._id),
    );
    const wantsCancel = req.body?.cancel === true;

    // Whole number, at least 1 (falls back to 1 if missing or NaN)
    const headcount = Math.max(
      1,
      Number.parseInt(req.body?.headcount, 10) || 1,
    );

    // Decide what to do: 'add' | 'update' | 'cancel'
    let action, filter, update, successMessage;

    if (wantsCancel) {
      if (!isAttending) {
        errors.events = 'You are not attending this event!';
        return res.status(400).json(errors);
      }
      action = 'cancel';
      filter = { _id: eventId };
      update = { $pull: { attendees: { _id: user._id } } };
      successMessage = 'You are no longer attending this event!';
    } else if (isAttending) {
      action = 'update';
      filter = { _id: eventId, 'attendees._id': user._id };
      update = { $set: { 'attendees.$.headcount': headcount } };
      successMessage = 'Your RSVP has been updated!';
    } else {
      action = 'add';

      const attendee = {
        _id: user._id,
        name: `${user.firstName} ${user.lastName}`,
        ...(user.notify === 'sms' && { phone: user.phone }),
        ...(user.notify === 'email' && { email: user.email }),
        headcount, // sanitized value, never NaN
        notify: user.notify,
      };

      // $ne makes the push atomic, so a double submit can't add the user twice
      filter = { _id: eventId, 'attendees._id': { $ne: user._id } };
      update = { $push: { attendees: attendee } };
      successMessage = 'You are now attending this event!';
    }

    const updated = await Event.findOneAndUpdate(filter, update, {
      returnDocument: 'after',
      runValidators: true,
    }).populate('createdBy');

    // No match means the attendee list changed between our read and write
    // (for example a double click), so ask the client to retry
    if (!updated) {
      errors.events = 'Your RSVP changed while processing. Please try again.';
      return res.status(409).json(errors);
    }

    // if (action === 'add') {
    //   const headcountMessage =
    //     req?.body?.headcount - 1 > 0
    //       ? ` and your ${req?.body?.headcount - 1} guest(s)`
    //       : '';
    //   if (user.notify === 'sms') {
    //     await twilioClient.messages.create({
    //       body: `Let's Do Something: Hello, ${
    //         user.firstName
    //       }! Your RSVP has been received! We can't wait to see you${headcountMessage}! If you have any questions, please contact the host at ${
    //         event.createdBy.notify === 'sms'
    //           ? event.createdBy.phone
    //           : event.createdBy.notify === 'email' && event.createdBy.email
    //       }. See you there! `,
    //       from: process.env.TWILIO_NUMBER,
    //       to: `+1${user.phone}`,
    //     });
    //   } else if (user.notify === 'email') {
    //     const msg = {
    //       to: user.email,
    //       from: process.env.SG_BASE_EMAIL,
    //       subject: 'RSVP Accepted!',
    //       html: `<div style="max-width: 800px; text-align: center; border: 5px solid ${
    //         event.label
    //       };">
    // 				<h3>Hello, ${user?.firstName}!</h3>
    // 				<h4>Your RSVP has been received! We can't wait to see you${headcountMessage}!</h4>
    // 				<h4>If you have any questions, please contact the host at ${
    //           event.createdBy.notify === 'sms'
    //             ? event.createdBy.phone
    //             : event.createdBy.notify === 'email' && event.createdBy.email
    //         }. See you there!</h4>
    // 			</div>`,
    //     };

    //     await sgMail.send(msg);
    //   }

    //   await Notification.insertNotification(
    //     event?.createdBy,
    //     attendee?._id,
    //     updated?.type,
    //     updated?.label,
    //     'rsvp',
    //   );
    // } else if (action === 'cancel') {
    //   if (user.notify === 'sms') {
    //     await twilioClient.messages.create({
    //       body: `Let's Do Something: Hello, ${user.firstName}! We get it, sometimes things come up. With that in mind, your RSVP for ${event.type} has been canceled. We hope all is well, and that you can make it to the next event!`,
    //       from: process.env.TWILIO_NUMBER,
    //       to: `+1${user.phone}`,
    //     });
    //   } else if (user.notify === 'email') {
    //     const msg = {
    //       to: user.email,
    //       from: process.env.SG_BASE_EMAIL,
    //       subject: "Sorry you can't make it...",
    //       html: `<div style="max-width: 800px; text-align: center; border: 5px solid ${event.label}">
    // 				<h3>Hello, ${user?.firstName}!</h3>
    // 				<h4>We get it, sometimes things come up. With that in mind, your RSVP for ${event.type} has been canceled.</h4>
    // 				<h3>We hope all is well, and that you can make it to the next event!</h3>
    // 			</div>`,
    //     };
    //     await sgMail.send(msg);
    //   }
    // }

    const events = await Event.find({
      $or: [
        {
          isPublic: true,
        },
        {
          createdBy: req?.profile?._id,
        },
        {
          invitedGuests: req?.profile?._id,
        },
        {
          invitedGuests: req?.profile?.email,
        },
        {
          invitedGuests: req?.profile?.phone,
        },
      ],
    }).populate('createdBy');

    const currents = getCurrentEvents(events);

    const userProfile = await Profile.findOne({ _id: req?.profile._id })
      .populate('friends')
      .populate('myEvents')
      .populate('myMemories')
      .populate({ path: 'myEvents', populate: { path: 'createdBy' } })
      .populate('eventsAttending')
      .populate({ path: 'eventsAttending', populate: { path: 'createdBy' } });

    res.json({
      updated,
      userProfile,
      events,
      currents,
      success: successMessage,
    });
  } catch (err) {
    console.log(err);
    errors.message = 'Error adding attendee!';
    return res.status(500).json(errors);
  }
});

// Delete
router.delete('/api/events/:eventId/delete', canDelete, async (req, res) => {
  const errors = {};

  try {
    const { eventId } = req?.params;
    const deletedEvent =
      await Event.findByIdAndDelete(eventId).populate('createdBy');

    if (!deletedEvent) {
      errors.message = 'Error, event not found!';
      return res.status(404).json(errors);
    }

    // if (dayjs(new Date()).isBefore(dayjs(new Date(deletedEvent.date)))) {
    //   const { type, date, time, label, createdBy, invitedGuests } =
    //     deletedEvent;
    //   const host = createdBy.firstName + ' ' + createdBy.lastName;
    //   let subject = `${type} has been cancelled`;
    //   let smsMessage;
    //   let emailMessage;

    //   if (type === 'Party' || type === 'Movies') {
    //     smsMessage = `Let's Do Something: Unfortunately, the ${type} on ${date} at ${dayjs(
    //       time,
    //     ).format(
    //       'h:mm a',
    //     )} hosted by ${host}, has been cancelled. If you have already RSVP'd, please remember to remove it from your calendar.`;
    //     emailMessage = `Unfortunately, the ${type} on ${date} at ${dayjs(
    //       time,
    //     ).format(
    //       'h:mm a',
    //     )} hosted by ${host}, has been cancelled. If you have already RSVP'd, please remember to remove it from your calendar.`;
    //   } else {
    //     smsMessage = `Let's Do Something: Unfortunately, ${type} on ${date} at ${dayjs(
    //       time,
    //     ).format(
    //       'h:mm a',
    //     )} hosted by ${host}, has been cancelled. If you have already RSVP'd, please remember to remove it from your calendar.`;
    //     emailMessage = `Unfortunately, ${type} on ${date} at ${dayjs(
    //       time,
    //     ).format(
    //       'h:mm a',
    //     )} hosted by ${host}, has been cancelled. If you have already RSVP'd, please remember to remove it from your calendar.`;
    //   }

    //   invitedGuests?.forEach(async (item) => {
    //     if (item.notify === 'sms') {
    //       await twilioClient.messages.create({
    //         body: smsMessage,
    //         from: process.env.TWILIO_NUMBER,
    //         to: `+1${item.phone}`,
    //       });
    //     } else if (item.notify === 'email') {
    //       const msg = {
    //         to: item.email,
    //         from: process.env.SG_BASE_EMAIL,
    //         subject: subject,
    //         html: `<div style="max-width: 800px; display: flex; flex-direction: column; text-align: center; border: 5px solid ${label}; padding: 20px;">
    // 					<h3>${emailMessage}</h3>
    // 				</div>`,
    //       };

    //       await sgMail.send(msg);
    //     }
    //   });
    // }

    const userProfile = await Profile.findOne({ _id: req?.profile._id })
      .populate('friends')
      .populate('myEvents')
      .populate({ path: 'myEvents', populate: { path: 'createdBy' } })
      .populate('eventsAttending')
      .populate({ path: 'eventsAttending', populate: { path: 'createdBy' } })
      .populate({ path: 'myMemories' });

    const events = await Event.find({
      $or: [
        {
          isPublic: true,
        },
        {
          createdBy: req?.profile?._id,
        },
        {
          invitedGuests: req?.profile?._id,
        },
        {
          invitedGuests: req?.profile?.email,
        },
        {
          invitedGuests: req?.profile?.phone,
        },
      ],
    }).populate('createdBy');

    const currents = getCurrentEvents(events);

    res.json({
      userProfile,
      events,
      currents,
      success: 'Event deleted successfully!',
    });
  } catch (err) {
    errors.message = 'Error deleting event!';
    return res.status(500).json(errors);
  }
});

// Send Invite
router.post('/api/events/invite', canInvite, async (req, res) => {
  let errors = {};
  const { guest, type, date, time } = req?.body;

  try {
    if (guest.notify === 'sms' && isPhone(guest.phone)) {
      await twilioClient.messages.create({
        body: `Let's Do Something: Great news! You've been invited to ${type} on ${date} at ${dayjs(
          time,
        ).format('h:mm a')} by ${
          req?.profile?.firstName
        }. Click here -> https://letsdosomething.net to RSVP!`,
        from: process.env.TWILIO_NUMBER,
        to: `+1${guest.phone}`,
      });
    } else if (guest.notify === 'email' && isEmail(guest.email)) {
      const msg = {
        to: guest.email,
        from: process.env.SG_BASE_EMAIL,
        subject: `You have been invited to ${type}!`,
        html: `<div>
						<h4>You've been invited to ${type} on ${date} at ${dayjs(time).format(
              'h:mm a',
            )} by ${req?.profile?.firstName}.</h4>
						<h5>Click <a href="https://letsdosomething.net" style={{textDecoration: none}}>here</a> to RSVP!</h5>
					</div>`,
      };

      await sgMail.send(msg);
    }

    res.json({ message: 'Invite sent successfully!' });
  } catch (err) {
    errors.event = 'Error sending invite!';
    console.log('Invite Error', err);
    return res.status(400).json(errors);
  }
});

// Send Reminders
router.post('/api/events/reminders', canManage, async (req, res) => {
  let errors = {};
  const targetEvent = await Event.findById(req?.body?.eventId);

  try {
    targetEvent.attendees.forEach(async (guest) => {
      if (guest.notify === 'sms') {
        await twilioClient.messages.create({
          body: `Let's Do Something: Update! You are only 1 week away from brunch!`,
          from: process.env.TWILIO_NUMBER,
          to: `+1${guest.phone}`,
        });
      } else if (guest.notify === 'email') {
        const msg = {
          to: guest.email,
          from: process.env.SG_BASE_EMAIL,
          subject: 'Almost There...',
          text: 'You are only 1 week away from brunch!',
          html: '<strong>So close!</strong>',
        };

        await sgMail.send(msg);
      }
    });

    res.json({ message: 'Reminders sent successfully!' });
  } catch (err) {
    errors.event = 'Error sending reminders!';
    return res.status(400).json(errors);
  }
});

module.exports = router;
