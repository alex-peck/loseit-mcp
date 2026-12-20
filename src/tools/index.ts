import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { LoseItSyncClient } from "../loseit/syncClient.js";
import { registerGetDailySummaryTool } from "./getDailySummary.js";
import { registerGetDailySummariesTool } from "./getDailySummaries.js";
import { registerGetFoodLogTool } from "./getFoodLog.js";
import { registerGetNutritionHistoryTool } from "./getNutritionHistory.js";
import { registerGetTopFoodsTool } from "./getTopFoods.js";
import { registerGetWeightHistoryTool } from "./getWeightHistory.js";

export function registerTools(
  server: McpServer,
  client: LoseItSyncClient,
): void {
  // Single-day tools.
  registerGetDailySummaryTool(server, client);
  registerGetFoodLogTool(server, client);

  // Bulk date-range tools all use the per-account sync mirror.
  registerGetDailySummariesTool(server, client);
  registerGetNutritionHistoryTool(server, client);
  registerGetTopFoodsTool(server, client);
  registerGetWeightHistoryTool(server, client);
}
