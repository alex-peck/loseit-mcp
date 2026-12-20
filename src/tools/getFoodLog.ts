import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { LoseItSyncClient } from "../loseit/syncClient.js";
import { dayNumberToDate } from "../loseit/gwt.js";
import { READ_ONLY_TOOL_ANNOTATIONS } from "./common.js";
import { resolveDayNumber } from "./dateRange.js";
import { errorResponse, textResponse } from "./response.js";

export function registerGetFoodLogTool(
  server: McpServer,
  client: LoseItSyncClient,
): void {
  server.registerTool(
    "loseit_get_food_log",
    {
      title: "Get Food Log",
      description:
        "Returns the food log for a given day. Each entry includes the food name, " +
        "brand, entryId, meal, servingAmount in servingUnit, " +
        "and per-food nutrition for the logged " +
        "portion (calories, protein, fat, saturatedFat, cholesterol, sodium, " +
        "carbohydrates, fiber, sugars; grams except calories/kcal and mg for " +
        "cholesterol/sodium). Also returns totalCalories for the day. A nutrient is " +
        "null when Lose It has no value for that food.",
      inputSchema: {
        date: z
          .string()
          .optional()
          .describe(
            "ISO date string (YYYY-MM-DD). Defaults to today.",
          ),
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async (args) => {
      try {
        const targetDayNumber = resolveDayNumber(args.date, client);

        const [day] = await client.getDays(targetDayNumber, targetDayNumber);
        return textResponse({
          date: dayNumberToDate(targetDayNumber).toISOString().slice(0, 10),
          entries: day?.entries ?? [],
          totalCalories: day?.nutrition.calories ?? 0,
          detailed: true,
        });
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
