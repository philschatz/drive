/**
 * Subduction's ephemeral frames, read just far enough to know which documents
 * one names.
 *
 * Presence travels as subduction's ephemeral messages: a document is a topic,
 * a device subscribes to the topics of the documents it has open, and a message
 * published on a topic goes to the devices subscribed to it. Document sync asks
 * the sync policy before anything about a document moves (keyhive-repo.ts).
 * Subscriptions do not: subduction sends a device's subscriptions — the ids of
 * the documents it has open — to every device it is connected to. A link
 * (subduction-links.ts) is the last place that can be stopped, so it reads each
 * frame it is handed with this.
 *
 * The layout is subduction's (`subduction_ephemeral/src/message.rs`), and a
 * frame that does not fit it reads as `unreadable` rather than as nothing, so a
 * link can refuse it:
 *
 *   bytes 0-3   "SUE\0"
 *   byte 4      0 = a message, 1 = subscribe, 2 = unsubscribe, 3 = subscribe rejected
 *   a message   the sender's key (32), the topic (32), then nonce, time, payload, signature
 *   the others  a count (2 bytes, big-endian), then that many topics (32 each)
 *
 * `tests/ephemeral-frames.test.ts` holds this to what the installed subduction
 * really sends.
 */

const SCHEMA = [0x53, 0x55, 0x45, 0x00]; // "SUE\0"
const TAG_MESSAGE = 0;
const TAG_SUBSCRIBE = 1;
const TAG_UNSUBSCRIBE = 2;
const TAG_REJECTED = 3;
const ID_BYTES = 32;
const HEADER_BYTES = SCHEMA.length + 1;
/** A message's topic follows the header and the sender's key. */
const MESSAGE_TOPIC_AT = HEADER_BYTES + ID_BYTES;
/** nonce (8), time (8), payload length (at least 1), signature (64). */
const MESSAGE_MIN_BYTES = MESSAGE_TOPIC_AT + ID_BYTES + 8 + 8 + 1 + 64;

export type EphemeralFrame =
  /** Something published on a topic. */
  | { kind: 'message'; topic: Uint8Array }
  /** The sender starts, or stops, listening on these topics. */
  | { kind: 'subscribe' | 'unsubscribe'; topics: Uint8Array[] }
  /** The sender refuses subscriptions the receiver asked for: topics the receiver named itself. */
  | { kind: 'rejected'; topics: Uint8Array[] }
  /** An ephemeral frame, but not one of the shapes above. */
  | { kind: 'unreadable' };

/** What an ephemeral frame names, or null if `bytes` is some other frame of subduction's. */
export function readEphemeralFrame(bytes: Uint8Array): EphemeralFrame | null {
  if (bytes.byteLength < HEADER_BYTES || SCHEMA.some((byte, i) => bytes[i] !== byte)) return null;
  const tag = bytes[SCHEMA.length];
  if (tag === TAG_MESSAGE) {
    if (bytes.byteLength < MESSAGE_MIN_BYTES) return { kind: 'unreadable' };
    return { kind: 'message', topic: bytes.slice(MESSAGE_TOPIC_AT, MESSAGE_TOPIC_AT + ID_BYTES) };
  }
  if (tag !== TAG_SUBSCRIBE && tag !== TAG_UNSUBSCRIBE && tag !== TAG_REJECTED) return { kind: 'unreadable' };
  if (bytes.byteLength < HEADER_BYTES + 2) return { kind: 'unreadable' };
  const count = (bytes[HEADER_BYTES] << 8) | bytes[HEADER_BYTES + 1];
  if (count === 0 || bytes.byteLength !== HEADER_BYTES + 2 + count * ID_BYTES) return { kind: 'unreadable' };
  const topics: Uint8Array[] = [];
  for (let at = HEADER_BYTES + 2; at < bytes.byteLength; at += ID_BYTES) topics.push(bytes.slice(at, at + ID_BYTES));
  return { kind: tag === TAG_SUBSCRIBE ? 'subscribe' : tag === TAG_UNSUBSCRIBE ? 'unsubscribe' : 'rejected', topics };
}

/** A subscribe or unsubscribe frame for these topics (at least one). */
export function encodeTopicsFrame(kind: 'subscribe' | 'unsubscribe', topics: Uint8Array[]): Uint8Array {
  if (topics.length === 0 || topics.length > 0xffff) throw new RangeError(`cannot name ${topics.length} topics in one frame`);
  const out = new Uint8Array(HEADER_BYTES + 2 + topics.length * ID_BYTES);
  out.set(SCHEMA);
  out[SCHEMA.length] = kind === 'subscribe' ? TAG_SUBSCRIBE : TAG_UNSUBSCRIBE;
  out[HEADER_BYTES] = topics.length >> 8;
  out[HEADER_BYTES + 1] = topics.length & 0xff;
  topics.forEach((topic, i) => {
    if (topic.byteLength !== ID_BYTES) throw new RangeError('a topic is 32 bytes');
    out.set(topic, HEADER_BYTES + 2 + i * ID_BYTES);
  });
  return out;
}
