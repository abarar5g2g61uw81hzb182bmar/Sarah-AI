import dotenv from 'dotenv';
dotenv.config();

export const config = {
  anthropicApiKey: process.env.ANTHROPIC_API_KEY,
  defaultModel: process.env.DEFAULT_MODEL || 'claude-sonnet-4-5-20250929',
  githubToken: process.env.GITHUB_TOKEN,
  githubUsername: process.env.GITHUB_USERNAME || 'abarar5g2g61uw81hzb182bmar',
  sarahName: process.env.SARAH_NAME || 'Sarah',

  // Available models (update IDs if Anthropic changes them)
  models: {
    haiku: 'claude-haiku-4-5-20251001',
    sonnet: 'claude-sonnet-4-5-20250929',
    opus: 'claude-opus-4-5-20251101',
    fable: 'claude-fable-4-5-20251201',
  },
};

if (!config.anthropicApiKey) {
  console.error('❌ ANTHROPIC_API_KEY missing in .env');
  process.exit(1);
}
