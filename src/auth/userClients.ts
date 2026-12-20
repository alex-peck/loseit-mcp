import { createHmac } from "node:crypto";

import type { HttpServerConfig } from "../config.js";
import { createUserConfig } from "../config.js";
import { LoseItSyncClient } from "../loseit/syncClient.js";
import type { EncryptedStore, StoredUser } from "./store.js";

export class UserClientManager {
  private readonly clients = new Map<string, { user: StoredUser; client: LoseItSyncClient }>();

  constructor(
    private readonly config: HttpServerConfig,
    private readonly store: EncryptedStore,
  ) {}

  async authenticate(email: string, password: string, timezone: string): Promise<StoredUser> {
    const normalizedEmail = email.trim().toLowerCase();
    const id = createHmac("sha256", this.config.encryptionSecret)
      .update(normalizedEmail, "utf8").digest("base64url");
    const existing = await this.store.read((state) => state.users[id]);
    const now = Date.now();
    const user: StoredUser = {
      id, email: normalizedEmail, password, timezone,
      createdAt: existing?.createdAt ?? now, updatedAt: now,
    };
    // Explicit OAuth sign-in must verify the supplied password, not a cached token.
    const client = this.createClient(user);
    user.syncSession = await client.signIn();
    await this.store.update((state) => { state.users[id] = user; });
    this.clients.set(id, { user, client });
    return user;
  }

  async getClient(userId: string): Promise<LoseItSyncClient> {
    const cached = this.clients.get(userId);
    if (cached) return cached.client;
    const user = await this.store.read((state) => state.users[userId]);
    if (!user) throw new Error("Authenticated Lose It account no longer exists");
    const existing = this.clients.get(userId);
    if (existing) return existing.client;
    const client = this.createClient(user);
    this.clients.set(userId, { user, client });
    return client;
  }

  private createClient(user: StoredUser): LoseItSyncClient {
    return new LoseItSyncClient(
      createUserConfig({ ...this.config.loseIt, timezone: user.timezone }, user.email, user.password),
      user.syncSession,
      async (session) => {
        if (this.clients.get(user.id)?.user !== user) return;
        await this.store.update((state) => {
          if (state.users[user.id] !== user) return;
          user.syncSession = session;
          delete user.session;
          user.updatedAt = Date.now();
        });
      },
    );
  }
}
