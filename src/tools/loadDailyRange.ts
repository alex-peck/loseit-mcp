import type { LoseItSyncClient } from "../loseit/syncClient.js";
import type { ResolvedDateRange } from "./dateRange.js";

export async function loadDailyRange(client: LoseItSyncClient, range: ResolvedDateRange) {
  return client.getDays(range.startDayNumber, range.endDayNumber);
}
