import path from "node:path";
import { Config } from "@remotion/cli/config";

Config.setVideoImageFormat("jpeg");
Config.setOverwriteOutput(true);
Config.setPixelFormat("yuv420p");
// The second film draws Star with the app's own code (src/components/Mascot/art.ts),
// which imports from "@/": the app's src folder.
Config.overrideWebpackConfig((c) => ({
  ...c,
  resolve: { ...c.resolve, alias: { ...(c.resolve?.alias ?? {}), "@": path.join(process.cwd(), "..", "src") } },
}));
