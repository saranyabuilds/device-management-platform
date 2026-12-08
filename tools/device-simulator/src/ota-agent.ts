import { OtaAgent, parseOtaAgentConfig } from './simulator/ota-agent';

async function main(): Promise<void> {
  const config = parseOtaAgentConfig(process.argv.slice(2), process.env);
  const agent = new OtaAgent(config);
  const shutdown = () => {
    agent.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await agent.start();
}

main().catch((error: unknown) => {
  console.error(`OTA agent failed to start: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
