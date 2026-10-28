import { Schema, model } from "mongoose";

/** Running numbers, one document per sequence: `{ _id: "orderNumber", seq }`. */
export interface ICounter {
  _id: string;
  seq: number;
}

const CounterSchema = new Schema<ICounter>(
  { _id: String, seq: { type: Number, default: 0 } },
  { versionKey: false },
);

const Counter = model<ICounter>("Counter", CounterSchema);

export default Counter;
