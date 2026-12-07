# 🤖 AYYOO BOT

### Your server. Your conversations. Your chaos.

**An AI-powered Discord bot with autonomous participation, an unhinged
personality, contextual roasting, server-level memory and
privacy-focused controls.**

AYYOO BOT is designed to make Discord communities more interactive. It
can participate in ordinary conversations, respond to member mentions,
deliver chaotic entertainment and provide configurable server-management
features, powered by locally hosted AI through Ollama.

------------------------------------------------------------------------

## 🚀 Add AYYOO BOT to Your Server

### [➕ INVITE AYYOO BOT](https://discord.com/oauth2/authorize?client_id=1577307084846932059)

Invite the bot to a server where you have permission to manage it.
Configure allowed channels and observation settings before using
autonomous participation.

## ✨ Features

### 💬 Autonomous Conversation

-   Participates in ordinary conversations without requiring an explicit
    mention.
-   Uses conversational context to decide when to respond.
-   Designed to avoid unnecessary or random interruptions.

### 🤖 AI-Powered Interaction

-   Local inference through Ollama.
-   Configurable AI model.
-   No mandatory hosted LLM API for the normal inference workflow.

### 🔥 Unhinged Personality

-   Chaotic humor, sarcasm and Indian slang-inspired responses.
-   Contextual roasting and configurable roast intensity.
-   Adapts its tone when conversations become serious or sensitive.

### 🎭 Entertainment Commands

  Command                  Purpose
  ------------------------ --------------------------------
  `/roast`                 Roast someone
  `/brutal-roast`          More intense roasting
  `/brutal-roast-config`   Configure Brutal Roast
  `/chaos`                 Generate chaotic entertainment
  `/quote`                 Generate a quote
  `/verdict`               Deliver a verdict
  `/rate`                  Rate something

### ⚙️ Server Management

-   Server setup and configuration.
-   Channel allowlisting and observation controls.
-   Quiet Mode and roast-level configuration.
-   Bot status, reporting and privacy preferences.

### 🧠 Memory System

-   Server-level memory.
-   Memory management commands.
-   Privacy opt-out controls and memory trust boundaries.
-   Server isolation.

### 🛡️ Safety and Reliability

-   Safety filtering and output validation.
-   Emergency Stop and controlled recovery.
-   Cooldowns and rate limits.
-   Permission and authorization checks.
-   SQLite persistent storage.
-   Graceful shutdown and single-instance protection.

## 🧰 Technology Stack

  Technology   Purpose
  ------------ -------------------------
  Node.js      Runtime
  TypeScript   Application development
  Discord.js   Discord integration
  Ollama       Local AI inference
  Gemma 3 4B   Configured local model
  SQLite       Persistent storage
  Vitest       Automated testing

## 🏠 Local AI Architecture

AYYOO BOT uses Ollama to run AI models locally. The configured model is
`gemma3:4b`. This avoids requiring a hosted LLM API for its normal AI
inference workflow.

## 📥 Download and Installation

### Option 1 --- Download ZIP (easiest)

1.  Open this GitHub repository.
2.  Click the green **Code** button.
3.  Select **Download ZIP**.
4.  Extract the ZIP archive.
5.  Open the extracted project folder.

### Option 2 --- Clone using Git

``` bash
git clone https://github.com/vishnuvardhan-26-01/AYYOO-Bot.git
cd AYYOO-Bot
```

## ⚙️ Requirements

-   Node.js and npm.
-   A Discord application and bot token.
-   Ollama installed and running locally.
-   A compatible model downloaded in Ollama.
-   Permission to add and configure bots in your Discord server.

Download Ollama: https://ollama.com/download

Pull the configured model:

``` bash
ollama pull gemma3:4b
```

## 🔧 Configuration

### 1. Install dependencies

``` bash
npm install
```

### 2. Configure environment variables

Copy `.env.example` to `.env` and configure your own values:

``` env
DISCORD_TOKEN=YOUR_DISCORD_BOT_TOKEN
OLLAMA_URL=http://127.0.0.1:11434
OLLAMA_MODEL=gemma3:4b
DATABASE_PATH=./data/ayyoo.db
```

Replace the placeholder token with your own Discord bot token. **Never
share or upload your real `.env` file.**

### 3. Start AYYOO BOT

The project has previously been started with:

``` bash
npm start
```

Verify the available scripts in `package.json` for the version you
download. Valid configuration and required local services must be
available.

## 🎮 Discord Commands

AYYOO BOT provides 15 slash commands:

  Command                  Description
  ------------------------ -----------------------------
  `/setup`                 Configure the bot
  `/observe`               Manage observation settings
  `/channels`              Configure allowed channels
  `/quiet`                 Manage Quiet Mode
  `/roast-level`           Configure roast intensity
  `/status`                Check bot status
  `/help`                  Display help
  `/report`                Generate a report
  `/roast`                 Roast someone
  `/brutal-roast`          Intense roasting
  `/brutal-roast-config`   Configure Brutal Roast
  `/chaos`                 Generate chaos
  `/quote`                 Generate a quote
  `/verdict`               Generate a verdict
  `/rate`                  Rate something

Some commands require owner or administrator permissions.

## 🔐 Privacy and Security

The project includes privacy opt-out functionality, server-level memory
controls, channel allowlisting, Quiet Mode, authorization checks, safety
filtering and local AI inference.

Never publish: - `.env` or Discord bot tokens. - API keys and
passwords. - Production database files. - SQLite WAL and SHM files. -
Private logs or conversation history. - Runtime lock files and
descriptors.

Use `.env.example` as a safe configuration template.

## 🧩 Customization

Developers can explore and modify: - AI model configuration. - Bot
personality and roast behavior. - Autonomous participation. - Server
configuration. - Memory behavior. - Safety settings, cooldowns and rate
limits. - Discord command functionality.

## 📊 Project Status

**Version:** V2.2\
**Status:** Functionally verified in a live Discord server.

The V2.2 release was tested for autonomous conversation participation,
direct mentions from the owner and another server member, Discord
command functionality, local Ollama integration, and safety and privacy
controls.

These results describe the tested configuration and do not guarantee
identical behavior in every deployment.

## 🤝 Contributions

Contributions, suggestions and improvements are welcome.

1.  Fork this repository.
2.  Create a branch for your change.
3.  Make and test your changes.
4.  Submit a pull request.

Do not submit credentials, personal information, private databases or
production logs.

## 📜 License

A license must be added to the repository to establish permissions for
using, modifying and distributing the code. Until a license is added, do
not assume the code is licensed for reuse.

## 🔗 Useful Links

-   **GitHub Repository:**
    https://github.com/vishnuvardhan-26-01/AYYOO-Bot
-   **Discord Invitation:**
    https://discord.com/oauth2/authorize?client_id=1577307084846932059
-   **Ollama:** https://ollama.com/
-   **Discord Developer Portal:**
    https://discord.com/developers/applications

------------------------------------------------------------------------

### 🤖 AYYOO BOT

**Not another silent Discord bot. A new member of your server with
absolutely no chill.** 🔥

*Built with chaos. Powered by local AI.*
