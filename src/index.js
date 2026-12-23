#!/usr/bin/env node

import readline from 'readline';
import chalk from 'chalk';
import ora from 'ora';
import { config } from './config.js';
import { chat, getAvailableModels } from './claude.js';
import { clearHistory } from './memory.js';
import { isGithubReady } from './github.js';

let currentModel = config.defaultModel;
const models = getAvailableModels();

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  prompt: chalk.cyan('You > '),
});

function printWelcome() {
  console.clear();
  console.log(chalk.bold.magenta('\n  ╔══════════════════════════════════════╗'));
  console.log(chalk.bold.magenta('  ║           S A R A H   A I            ║'));
  console.log(chalk.bold.magenta('  ╚══════════════════════════════════════╝\n'));
  console.log(chalk.gray('  Personal coding agent for Constant Abrar\n'));
  console.log(chalk.white(`  Current model : ${chalk.green(currentModel)}`));
  console.log(chalk.white(`  GitHub        : ${isGithubReady() ? chalk.green('Connected') : chalk.yellow('Not configured')}`));
  console.log(chalk.gray('\n  Commands: /model  /clear  /help  /exit\n'));
}

function showHelp() {
  console.log(chalk.yellow('\nAvailable commands:'));
  console.log('  /model          - Change AI model');
  console.log('  /clear          - Clear conversation memory');
  console.log('  /help           - Show this help');
  console.log('  /exit           - Quit Sarah\n');
}

async function changeModel() {
  console.log(chalk.yellow('\nAvailable models:'));
  Object.entries(models).forEach(([key, id], i) => {
    const isCurrent = id === currentModel ? chalk.green(' (current)') : '';
    console.log(`  ${i + 1}. ${key.padEnd(8)} → ${id}${isCurrent}`);
  });

  return new Promise((resolve) => {
    rl.question(chalk.cyan('\nSelect model number (or press Enter to cancel): '), (answer) => {
      const num = parseInt(answer.trim());
      const keys = Object.keys(models);
      if (num >= 1 && num <= keys.length) {
        currentModel = models[keys[num - 1]];
        console.log(chalk.green(`\n✓ Model changed to ${currentModel}\n`));
      } else {
        console.log(chalk.gray('\nCancelled.\n'));
      }
      resolve();
    });
  });
}

async function handleInput(input) {
  const text = input.trim();

  if (!text) return;

  // Commands
  if (text === '/exit' || text === '/quit') {
    console.log(chalk.magenta('\nBye! Sarah signing off.\n'));
    process.exit(0);
  }

  if (text === '/help') {
    showHelp();
    return;
  }

  if (text === '/clear') {
    clearHistory();
    console.log(chalk.green('\n✓ Conversation memory cleared.\n'));
    return;
  }

  if (text === '/model') {
    await changeModel();
    return;
  }

  // Normal chat
  const spinner = ora({ text: 'Sarah is thinking...', color: 'magenta' }).start();

  try {
    const { reply, usage } = await chat(text, currentModel);
    spinner.stop();

    console.log(chalk.magenta('\nSarah > ') + reply + '\n');

    if (usage) {
      console.log(chalk.gray(`  [${usage.input_tokens} in / ${usage.output_tokens} out]\n`));
    }
  } catch (err) {
    spinner.stop();
    console.error(chalk.red('\nError: ') + err.message + '\n');
  }
}

// Start
printWelcome();
rl.prompt();

rl.on('line', async (line) => {
  await handleInput(line);
  rl.prompt();
});

rl.on('close', () => {
  console.log(chalk.magenta('\nBye!\n'));
  process.exit(0);
});
