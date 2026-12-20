import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { LoseItSyncClient } from "../loseit/syncClient.js";
import { dayNumberToDate } from "../loseit/gwt.js";
import { READ_ONLY_TOOL_ANNOTATIONS } from "./common.js";
import { resolveDayNumber } from "./dateRange.js";
import { errorResponse, textResponse } from "./response.js";

export function registerGetDailySummaryTool(server: McpServer, client: LoseItSyncClient): void {
  server.registerTool(
    "loseit_get_daily_summary",
    {
      title: "Get Daily Summary",
      description: "Returns a day's synced calorie totals and most recent recorded weight (up to 30 days back). Use loseit_get_daily_summaries for date ranges.",
      inputSchema: { date: z.string().optional().describe("YYYY-MM-DD; defaults to today.") },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({ date }) => {
      try {
        const day = resolveDayNumber(date, client);
        const today = resolveDayNumber(undefined, client);
        const weekStart = today - dayNumberToDate(today).getUTCDay();
        const currentWeek = day >= weekStart && day <= weekStart + 6;
        const earliest = client.getEarliestDay();
        const days = await client.getDays(
          day < earliest ? day : Math.max(day - 29, earliest),
          currentWeek ? weekStart + 6 : day,
        );
        const match = days.find((entry) => entry.dayNumber === day);
        if (!match) return errorResponse(new Error("No synced summary found for the requested date"));
        const summary = ({ date, dayNumber, caloriesBudget, caloriesEaten, exerciseCalories, caloriesRemaining }: typeof match) =>
          ({ date, dayNumber, caloriesBudget, caloriesEaten, exerciseCalories, caloriesRemaining });
        return textResponse({
          ...summary(match),
          weight: days.reduce<number | null>((weight, entry) =>
            entry.dayNumber <= day ? entry.weight ?? weight : weight, null),
          weekEntries: currentWeek ? days.filter((entry) => entry.dayNumber >= weekStart).map(summary) : [summary(match)],
        });
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
