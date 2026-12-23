# Sarah AI

Personal Claude-powered coding agent (Terminal / CLI).

Built for Constant Abrar / Constant Abrar Co.

## Features (v0.1)

- Interactive terminal chat
- Model selection (Haiku / Sonnet / Opus / Fable)
- Conversation memory
- GitHub tools (coming next): read/write files, commit, PR

## Quick Start

1. Clone the repo
```bash
git clone https://github.com/abarar5g2g61uw81hzb182bmar/Sarah-AI.git
cd Sarah-AI
```

2. Install dependencies
```bash
npm install
```

3. Setup environment
```bash
cp .env.example .env
```
Open `.env` and add your `ANTHROPIC_API_KEY`.

4. Run
```bash
npm start
```

## Commands inside Sarah

- `/model` - Change model
- `/clear` - Clear conversation memory
- `/help` - Show help
- `/exit` - Quit

## Roadmap

- [x] Basic CLI + model selection
- [ ] GitHub tools (read, write, commit, PR)
- [ ] Local file system tools
- [ ] Project generation (websites, apps)
- [ ] Better memory + long context
