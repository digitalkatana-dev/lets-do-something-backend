const { Schema, model } = require('mongoose');

const eventSchema = new Schema(
  {
    type: {
      type: String,
      required: true,
    },
    date: {
      type: String,
      required: true,
    },
    time: {
      type: String,
      required: true,
    },
    location: {
      type: String,
      required: true,
    },
    notes: {
      type: String,
    },
    label: {
      type: String,
      required: true,
    },
    isPublic: {
      type: Boolean,
      default: false,
    },
    rsvpOpen: {
      type: Boolean,
      default: true,
    },
    invitedGuests: [
      {
        type: String,
      },
    ],
    attendees: [
      {
        _id: {
          type: Schema.Types.ObjectId,
          ref: 'Profile',
          required: true,
        },
        name: {
          type: String,
          required: true,
        },
        email: {
          type: String,
          trim: true,
          lowercase: true,
        },
        phone: {
          type: String,
        },
        headcount: {
          type: Number,
          min: 1,
          default: 1,
        },
        notify: {
          type: String,
          enum: ['sms', 'email'],
        },
      },
    ],
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'Profile',
      required: [true, 'Author is required'],
    },
  },
  {
    toJSON: {
      virtuals: true,
    },
    toObject: {
      virtuals: true,
    },
    timestamps: true,
  },
);

model('Event', eventSchema);
