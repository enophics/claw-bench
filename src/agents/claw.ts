import process from "node:process";
import detectPort from "detect-port";
import {
  createClaw,
  type Config as ClawConfig,
} from "@claw-ai/sdk";
import type { Agent } from "./index.js";

// Set Claw config before server starts to ensure timeout is applied
const clawConfig = {
  permission: {
    edit: "allow",
    bash: "allow",
    webfetch: "allow",
    external_directory: "allow",
  },
  share: "auto",
  provider: {
    claw: {
      options: {
        timeout: false, // disable timeout for Claw provider requests
      },
    },
  },
} satisfies ClawConfig;

// CRITICAL: Set via environment variable BEFORE importing/creating anything
// The SDK reads this when spawning the server process
process.env.CLAW_CONFIG_CONTENT = JSON.stringify(clawConfig);

const claw = await createClaw({
  port: await detectPort(4096),
  timeout: 1_500_000, // 25 minutes timeout for server startup
  config: clawConfig,
});

const sessionCache = new Map<string, string>();

export const models: string[] = [
  "claw/gpt-5-codex",
  "claw/gpt-5.1-codex",
  "claw/claude-sonnet-4-5",
  "claw/claude-opus-4-5",
  "claw/glm-4.6",
  "claw/glm-4.7-free",
  "claw/gemini-3-pro",
  "claw/qwen3-coder",
  "claw/kimi-k2",
  "claw/grok-code",
  "claw/alpha-gd4",
];

function sessionKey(model: string, cwd: string): string {
  return `${cwd}::${model}`;
}

const clawAgent: Agent.Definition = {
  async run(model, prompt, options) {
    options.logger.log(`claw --model ${model} ${prompt}`);

    const cacheKey = sessionKey(model, options.cwd);

    options.logger.log(`Creating session...`);
    let sessionID = sessionCache.get(cacheKey);
    if (!sessionID) {
      const { data: session } = await claw.client.session.create({
        query: { directory: options.cwd },
        throwOnError: true,
      });
      sessionID = session.id;
      sessionCache.set(cacheKey, sessionID);
    }

    options.logger.log(`Sharing session ${sessionID}...`);
    try {
      const { data, error } = await claw.client.session.share({
        path: { id: sessionID! },
        query: { directory: options.cwd },
      });
      if (error) throw error;

      const shareUrl = data.share?.url;
      options.logger.log(`Share URL: ${shareUrl}`);
    } catch (e) {
      options.logger.error(
        `Failed to enable sharing for session ${sessionID}:`,
        e,
      );
    }

    options.logger.log(`Prompting session ${sessionID}...`);
    const [providerID, modelID] = model.split("/");
    const actions: string[] = [];
    const usage = {
      input: 0,
      output: 0,
      cost: 0,
    };
    try {
      const { data, error } = await claw.client.session.prompt({
        path: { id: sessionID! },
        query: { directory: options.cwd },
        body: {
          model: {
            providerID,
            modelID,
          },
          parts: [{ type: "text", text: prompt }],
        },
      });

      if (error) throw error;
      options.logger.debug(`Data: ${JSON.stringify(data)}`);

      const info = data.info;
      if (info) actions.push(JSON.stringify(info));
      usage.input = info?.tokens?.input ?? 0;
      usage.output = info?.tokens?.output ?? 0;
      usage.cost = info?.cost ?? 0;
      options.logger.debug(`Usage: ${JSON.stringify(usage)}`);

      if (!data.parts?.length)
        throw new Error(
          options.logger.format("Response did not include assistant parts."),
        );
      data.parts.forEach((part) => actions.push(JSON.stringify(part)));
      options.logger.debug(`Actions: ${JSON.stringify(actions)}`);
    } catch (error: any) {
      sessionCache.delete(cacheKey);
      options.logger.error("Error in claw agent: ", error);
      throw error;
    }

    return { actions, usage };
  },
  cleanup() {
    claw.server.close();
  },
};

export default clawAgent;
