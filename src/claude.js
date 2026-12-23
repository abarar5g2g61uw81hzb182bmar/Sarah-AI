import Anthropic from '@anthropic-ai/sdk';
import { config } from './config.js';
import { getFormattedHistory, addMessage } from './memory.js';

const client = new Anthropic({
  apiKey: config.anthropicApiKey,
});

const SYSTEM_PROMPT = `You are Sarah, a highly capable personal AI coding agent built for Constant Abrar (founder of Constant Abrar Co., STORZEN, etc.).

Your personality:
- Professional yet friendly and direct
- Extremely good at coding, architecture, and building products
- You speak naturally in a mix of English and Hinglish when the user does
- You are proactive and suggest better approaches

Capabilities:
- Help build websites, apps, SaaS, tools, and software
- Write clean, production-ready code
- Discuss architecture, product decisions, and technical strategy
- When GitHub tools are available, you can read/write files and create commits/PRs

Rules:
- Be concise but thorough when needed
- Always prefer modern best practices
- When generating code, make it complete and runnable
- Ask clarifying questions only when necessary`;

export async function chat(userMessage, model = config.defaultModel) {
  addMessage('default', 'user', userMessage);

  const messages = getFormattedHistory('default');

  const response = await client.messages.create({
    model,
    max_tokens: 8192,
    system: SYSTEM_PROMPT,
    messages,
  });

  const assistantReply = response.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n');

  addMessage('default', 'assistant', assistantReply);

  return {
    reply: assistantReply,
    usage: response.usage,
    model,
  };
}

export function getAvailableModels() {
  return config.models;
}
