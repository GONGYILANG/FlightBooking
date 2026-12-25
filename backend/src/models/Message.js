import mongoose from "mongoose";

const { Schema } = mongoose;

const eventSchema = new Schema(
  {
    tool: { type: String, required: true },
    result: { type: Schema.Types.Mixed, required: true },
  },
  { _id: false },
);

const messageSchema = new Schema(
  {
    session: { type: Schema.Types.ObjectId, ref: "Session", required: true },
    sequence: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    role: { type: String, enum: ["user", "assistant"], required: true },
    content: { type: String, required: true },
    // Assistant-only fields: derived UI event cards and full provider transcript (assistant/tool messages).
    events: { type: [eventSchema], default: undefined },
    llmMessages: { type: [Schema.Types.Mixed], default: undefined },
  },
  { timestamps: true, collection: "messages", minimize: false },
);

messageSchema.index({ session: 1, sequence: 1 }, { unique: true });

export default mongoose.model("Message", messageSchema);
