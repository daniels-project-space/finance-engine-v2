import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../convex/_generated/api";
import { mergeConfig, type AppConfig } from "../../lib/appConfig";

export async function getAppConfig(cx: ConvexHttpClient): Promise<AppConfig> {
  return mergeConfig(await cx.query(api.pipeline.getConfig, { key: "app" }));
}
