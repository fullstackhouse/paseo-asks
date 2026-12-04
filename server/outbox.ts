import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AskImage } from "../shared/images";

export interface Delivery {
  id: string;
  agentId: string;
  workspaceId: string;
  /** Absent for messages about asks in general, such as the nudge or a refresh. */
  askId?: string;
  text: string;
  /** No human is behind it: a reminder or a PR change. The agent may answer it with no update. */
  automated?: boolean;
  /** What the human pasted or picked with it. Kept only while pending: dropped once the entry settles. */
  images?: AskImage[];
  createdAt: string;
  state: "pending" | "sent" | "failed";
  attempts: number;
  error?: string;
}

/** `steerable`: mid-turn, on a provider that takes a steer into the running turn instead of interrupting it. */
export type AgentState = "idle" | "steerable" | "running" | "gone";

/** Mid-turn, whether or not a message can join the turn. */
export const isWorking = (state: AgentState): boolean => state === "running" || state === "steerable";

export interface Courier {
  state(agentId: string): Promise<AgentState>;
  /** `automated`: nothing in the message comes from the human, so its turn may fold. */
  send(agentId: string, text: string, messageId: string, automated: boolean, images: AskImage[]): Promise<void>;
}

const MAX_ATTEMPTS = 5;

/** Why messages were given up on: the agent is gone, or every attempt to reach it failed. */
export type UndeliverableReason = "gone" | "failed";
const KEEP_DELIVERED = 200;

/**
 * Messages to agents, written to disk before any send. A message goes out batched, steered into a
 * running turn when the provider allows it. Otherwise it waits for the turn to end, since a send
 * mid-turn would interrupt it.
 */
export class Outbox {
  private readonly path: string;
  private entries: Delivery[];
  private flushing: Promise<void> = Promise.resolve();
  private seq = 0;
  /** Ids on their way to the agent: too late to cancel. */
  private readonly sending = new Set<string>();

  constructor(
    root: string,
    private readonly courier: Courier,
    private readonly onUndeliverable: (deliveries: Delivery[], reason: UndeliverableReason) => Promise<void> = async () => {},
    private readonly now: () => Date = () => new Date(),
  ) {
    this.path = join(root, "outbox.json");
    this.entries = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : [];
  }

  pending(agentId?: string): Delivery[] {
    return this.entries.filter((entry) => entry.state === "pending" && (!agentId || entry.agentId === agentId));
  }

  enqueue(input: Pick<Delivery, "agentId" | "workspaceId" | "askId" | "text" | "automated" | "images">): Delivery {
    const { images, ...rest } = input;
    const delivery: Delivery = {
      ...rest,
      ...(images?.length ? { images } : {}),
      id: `${this.now().getTime().toString(36)}-${(this.seq++).toString(36)}`,
      createdAt: this.now().toISOString(),
      state: "pending",
      attempts: 0,
    };
    this.entries.push(delivery);
    this.save();
    return delivery;
  }

  /** Takes back those of `ids` that have not gone out. Returns the rest: sent, on their way, or no longer kept. */
  cancel(ids: readonly string[]): Delivery[] {
    const taken = new Set(
      ids.filter((id) => this.entries.some((entry) => entry.id === id && entry.state === "pending" && !this.sending.has(id))),
    );
    if (taken.size) {
      this.entries = this.entries.filter((entry) => !taken.has(entry.id));
      this.save();
    }
    return ids.filter((id) => !taken.has(id)).flatMap((id) => this.entries.filter((entry) => entry.id === id));
  }

  /** Delivers what can be delivered now. Calls are serialized so nothing is sent twice. */
  flush(agentId?: string): Promise<void> {
    this.flushing = this.flushing.then(() => this.flushNow(agentId)).catch((error) => {
      console.error("[asks] outbox flush failed", error);
    });
    return this.flushing;
  }

  private async flushNow(agentId?: string): Promise<void> {
    const byAgent = new Map<string, Delivery[]>();
    for (const entry of this.pending(agentId)) {
      byAgent.set(entry.agentId, [...(byAgent.get(entry.agentId) ?? []), entry]);
    }
    for (const [target, queued] of byAgent) {
      const state = await this.courier.state(target).catch(() => "idle" as const);
      // Cancelled while the state was read.
      const batch = queued.filter((entry) => this.entries.includes(entry));
      if (state === "running" || !batch.length) continue;
      if (state === "gone") {
        for (const entry of batch) Object.assign(entry, { state: "failed", error: "agent is gone" });
        this.save();
        await this.onUndeliverable(batch, "gone");
        continue;
      }
      for (const entry of batch) this.sending.add(entry.id);
      try {
        // A click batched with a reminder is the human's message, so the whole batch is.
        const automated = batch.every((entry) => entry.automated === true);
        const images = batch.flatMap((entry) => entry.images ?? []);
        await this.courier.send(target, batch.map((entry) => entry.text).join("\n"), batch[0]!.id, automated, images);
        for (const entry of batch) entry.state = "sent";
      } catch (error) {
        for (const entry of batch) {
          entry.attempts += 1;
          entry.error = error instanceof Error ? error.message : String(error);
          if (entry.attempts >= MAX_ATTEMPTS) entry.state = "failed";
        }
        this.save();
        const failed = batch.filter((entry) => entry.state === "failed");
        if (failed.length) await this.onUndeliverable(failed, "failed");
        continue;
      } finally {
        for (const entry of batch) this.sending.delete(entry.id);
      }
      this.save();
    }
  }

  private save(): void {
    const pending = this.entries.filter((entry) => entry.state === "pending");
    const settled = this.entries.filter((entry) => entry.state !== "pending").slice(-KEEP_DELIVERED);
    // The kept history would otherwise hold every image ever sent.
    for (const entry of settled) delete entry.images;
    this.entries = [...settled, ...pending].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    writeFileSync(`${this.path}.tmp`, JSON.stringify(this.entries, null, 2));
    renameSync(`${this.path}.tmp`, this.path);
  }
}
