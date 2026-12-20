import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";

import type { LoseItConfig } from "../config.js";
import { dateToDayNumber, dayNumberToDate, getTimezoneOffset, localTodayAsUTCDate } from "./gwt.js";
import { dailyRecords, encodePull, mergeBundle } from "./syncBundle.js";
import type { RecordData } from "./syncBundle.js";

const LOGIN = "https://sync.loseit.com/account/login";
const GATEWAY = "https://gateway.loseit.com/user/loseItTransactionBundle";
const VERSION = "18.5.400.8831";
const BOOTSTRAP_WINDOWS = [365, 180, 90, 30, 7, 1] as const;
const HISTORY_DAYS = BOOTSTRAP_WINDOWS[0];
const DELTA_OVERLAP = 60 * 60 * 1000;
const CACHE_MS = 60_000;

const sessionSchema = z.object({
  email: z.string(),
  deviceId: z.uuid(),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
});
export type SyncSession = z.infer<typeof sessionSchema>;

const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
});
const claimsSchema = z.object({
  sub: z.union([
    z.string().regex(/^\d{1,20}$/),
    z.number().int().nonnegative().transform(String),
  ]),
  exp: z.number().finite(),
});

function claims(token: string) {
  const payload = token.split(".")[1];
  if (!payload) throw new SyncApiError("Lose It returned an invalid sync token");
  // The gateway verifies the token; these claims only supply upstream request metadata.
  try {
    const result = claimsSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
    if (BigInt(result.sub) > 0xffff_ffff_ffff_ffffn) throw new Error("Invalid sync user ID");
    return result;
  } catch {
    throw new SyncApiError("Lose It returned an invalid sync token");
  }
}

export class SyncApiError extends Error {
  constructor(message: string, readonly status?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = "SyncApiError";
  }
}

export class LoseItSyncClient {
  private session: SyncSession | undefined;
  private readonly deviceId: string;
  private mirror = new Map<string, RecordData>();
  private cursor = 0;
  private coveredFrom = 0;
  private syncing: Promise<void> | undefined;

  constructor(
    private readonly config: Pick<LoseItConfig, "email" | "password" | "timezone" | "requestTimeoutMs">,
    saved?: SyncSession,
    private readonly save?: (session: SyncSession) => Promise<void>,
  ) {
    this.session = saved?.email === config.email ? saved : undefined;
    this.deviceId = this.session?.deviceId ?? randomUUID().toUpperCase();
  }

  static async local(config: LoseItConfig): Promise<LoseItSyncClient> {
    const path = config.sessionPath;
    if (path === null) return new LoseItSyncClient(config);
    let saved: SyncSession | undefined;
    try {
      const data: unknown = JSON.parse(await readFile(path, "utf8"));
      const parsed = sessionSchema.safeParse(data);
      if (parsed.success) saved = parsed.data;
      else if (!(data && typeof data === "object" && "cookies" in data)) {
        throw new Error("Invalid Lose It sync session cache");
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    return new LoseItSyncClient(config, saved, async (session) => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temp = `${path}.${randomUUID()}.tmp`;
      await writeFile(temp, JSON.stringify(session), { mode: 0o600 });
      await rename(temp, path);
    });
  }

  getTimezone(): string {
    return this.config.timezone;
  }

  getEarliestDay(): number {
    return this.coveredFrom || dateToDayNumber(localTodayAsUTCDate(this.getTimezone())) - HISTORY_DAYS + 1;
  }

  async signIn(): Promise<SyncSession> {
    if (this.session && claims(this.session.accessToken).exp > Date.now() / 1000) {
      return this.session;
    }
    return this.renew();
  }

  async getDays(start: number, end: number) {
    if (start < this.getEarliestDay()) this.rejectBeforeCoverage();
    if (this.cursor === 0 || Date.now() - this.cursor >= CACHE_MS || this.syncing) {
      this.syncing ??= this.sync().finally(() => { this.syncing = undefined; });
      await this.syncing;
    }
    // The first sync may settle on a shorter window than the default.
    if (start < this.getEarliestDay()) this.rejectBeforeCoverage();
    return dailyRecords(this.mirror, start, end);
  }

  private rejectBeforeCoverage(): never {
    throw new SyncApiError(`Lose It sync history is available from ${dayNumberToDate(this.getEarliestDay()).toISOString().slice(0, 10)}. Narrow the requested range.`);
  }

  private headers(): Record<string, string> {
    return {
      "x-Loseit-Device-Type": "iPhone",
      "x-Loseit-Version": VERSION,
      "x-Loseit-Device": this.deviceId,
      "x-Loseit-HoursFromGMT": String(Math.round(getTimezoneOffset(this.getTimezone()))),
      "User-Agent": `LoseIt!/${VERSION} (iOS 27.0; iPad8,6)`,
      Accept: "*/*",
    };
  }

  private async renew(): Promise<SyncSession> {
    if (this.session) {
      try {
        return await this.requestToken({
          grant_type: "refresh_token",
          access_token: this.session.accessToken,
          refresh_token: this.session.refreshToken,
        });
      } catch (error) {
        if (!(error instanceof SyncApiError && (error.status === 400 || error.status === 401))) throw error;
      }
    }
    return this.requestToken({
      grant_type: "password",
      username: this.config.email,
      password: this.config.password,
    });
  }

  private async requestToken(form: Record<string, string>): Promise<SyncSession> {
    const response = await fetch(LOGIN, {
      method: "POST",
      headers: this.headers(),
      body: new URLSearchParams(form),
      redirect: "error",
      signal: AbortSignal.timeout(this.config.requestTimeoutMs),
    });
    if (!response.ok) throw new SyncApiError(`Lose It ${form["grant_type"] === "password" ? "sign-in" : "token refresh"} failed (HTTP ${response.status})`, response.status);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new SyncApiError("Lose It returned a non-JSON sync sign-in response");
    }
    const parsed = tokenSchema.safeParse(body);
    if (!parsed.success) throw new SyncApiError("Lose It returned a malformed sync sign-in response");
    const refreshToken = parsed.data.refresh_token ?? this.session?.refreshToken;
    if (!refreshToken) throw new SyncApiError("Lose It did not return a sync refresh token");
    const session = {
      email: this.config.email, deviceId: this.deviceId,
      accessToken: parsed.data.access_token, refreshToken,
    };
    const identity = claims(session.accessToken);
    if (this.session && identity.sub !== claims(this.session.accessToken).sub) {
      throw new SyncApiError("Lose It returned a different account during session renewal");
    }
    await this.save?.(session);
    this.session = session;
    return session;
  }

  private async sync(): Promise<void> {
    const session = await this.signIn();
    if (this.cursor) {
      await this.pull(session, this.cursor - DELTA_OVERLAP, this.coveredFrom);
      return;
    }
    const today = dateToDayNumber(localTodayAsUTCDate(this.getTimezone()));
    // Lose It rejects (409) a first pull that starts too far back, so shrink the window until it is accepted.
    for (const [index, days] of BOOTSTRAP_WINDOWS.entries()) {
      const start = today - days + 1;
      const offsetHours = getTimezoneOffset(this.getTimezone(), dayNumberToDate(start));
      const since = dayNumberToDate(start).getTime() - (offsetHours + 1) * 3_600_000;
      try {
        await this.pull(session, since, start);
        return;
      } catch (error) {
        if (!(error instanceof SyncApiError && error.status === 409) || index === BOOTSTRAP_WINDOWS.length - 1) throw error;
        console.error(`Lose It rejected a ${days}-day initial sync; retrying with a shorter window.`);
      }
    }
  }

  private async pull(session: SyncSession, since: number, coveredFrom: number): Promise<void> {
    const requested = Date.now();
    const pull = (auth: SyncSession) => fetch(GATEWAY, {
      method: "POST",
      headers: {
        ...this.headers(),
        Authorization: `Bearer ${auth.accessToken}`,
        "Content-Type": "application/octet-stream",
      },
      body: encodePull(since, claims(auth.accessToken).sub),
      redirect: "error",
      signal: AbortSignal.timeout(Math.max(120_000, this.config.requestTimeoutMs)),
    });
    let response = await pull(session);
    if (response.status === 401) {
      await response.body?.cancel();
      response = await pull(await this.renew());
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).replace(/[^\x20-\x7e]+/g, " ").trim().slice(0, 160);
      throw new SyncApiError(`Lose It sync failed (HTTP ${response.status}${detail ? `: ${detail}` : ""})`, response.status);
    }
    if (/\b(?:html|json)\b/i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel();
      throw new SyncApiError("Lose It sync returned a non-protobuf response");
    }
    try {
      this.mirror = mergeBundle(this.mirror, Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      throw new SyncApiError("Could not decode the Lose It sync response", undefined, { cause: error });
    }
    this.cursor = requested;
    this.coveredFrom = coveredFrom;
  }
}
