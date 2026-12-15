<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/img/illustrations/01-hero-en-dark.webp" />
  <img alt="CC GUI chat panel in the IDE with the CLI menu open: Claude Code, Codex, Grok CLI, Kimi CLI, OpenCode, PI CLI, OMP CLI, DeepSeek Harness, MiniMax Code and ZCode" src="./docs/img/illustrations/01-hero-en-light.webp" />
</picture>

---

<div align="center">

# CC GUI（Claude, Codex and More）

<img width="120" alt="Image" src="./docs/images/idea-claude-code-gui-logo.png" />

**English** · [简体中文](./README.zh-CN.md)

<a href="https://trendshift.io/repositories/24968" target="_blank"><img src="https://trendshift.io/api/badge/repositories/24968" alt="zhukunpenglinyutong%2Fjetbrains-cc-gui | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>

![][github-contributors-shield] ![][github-forks-shield] ![][github-stars-shield] ![][github-issues-shield] ![][github-mit]

</div>

A powerful IntelliJ IDEA plugin that provides a visual interface for **Claude Code**, **OpenAI Codex** and more AI coding CLIs, making AI-assisted programming more efficient and intuitive.

<img width="850" alt="Image" src="/docs/img/banner.png" />

---

## Sponsors

<table>
<tr>
<td width="210" align="center"><a href="https://hunyuan.tencent.com/"><picture><source media="(prefers-color-scheme: dark)" srcset="./docs/images/sponsors/hunyuan-dark.svg" /><img src="./docs/images/sponsors/hunyuan-light.svg" alt="Tencent Hunyuan" width="184" /></picture></a></td>
<td><a href="https://hunyuan.tencent.com/"><b>Tencent Hunyuan</b></a> is Tencent's in-house family of large models, with strong Chinese writing, reasoning over complex context and reliable task execution, covering text, image, video and 3D generation.</td>
</tr>
<tr>
<td width="210" align="center"><a href="https://klingai.com/"><picture><source media="(prefers-color-scheme: dark)" srcset="./docs/images/sponsors/kling-dark.svg" /><img src="./docs/images/sponsors/kling-light.svg" alt="Kling AI" width="184" /></picture></a></td>
<td><a href="https://klingai.com/"><b>Kling AI</b></a> is Kuaishou's AI creative platform, offering native 4K video generation, motion control, start and end frame control, image generation and more.</td>
</tr>
</table>

> Want to appear here? For sponsorship, contact [kz298@nau.edu](mailto:kz298@nau.edu?subject=CC%20GUI%20Sponsorship)

---

## Installation

[CC GUI（Claude, Codex and More） Installation](https://plugins.jetbrains.com/plugin/29342-cc-gui-claude-or-codex-)

Windows users: see the [Windows Setup & Troubleshooting Guide](docs/WINDOWS_GUIDE.md).

---

## Performance Tips

### macOS Scrolling Performance

If you experience laggy scrolling in the chat panel or settings on macOS (especially with Retina displays), disable GPU acceleration:

**Add to VM options** (Help → Edit Custom VM Options):
```
-Dide.browser.jcef.gpu.disable=true
```

Then restart the IDE.

---

## Key Features

### Multi AI Engine Support
- **Claude Code** - Anthropic's official AI programming assistant, supporting Opus 4.5 and other models
- **OpenAI Codex** - OpenAI's powerful code generation engine
- **Grok CLI** - xAI's command-line coding assistant
- **Kimi CLI** - Moonshot AI's command-line coding assistant
- **OpenCode** - open-source AI coding agent for the terminal
- **PI CLI** - PI command-line coding assistant
- **OMP CLI** - OMP command-line coding assistant
- **DeepSeek Harness** - DeepSeek's command-line coding harness
- **Devin CLI** - Sign in with `devin auth login`, then select Devin CLI to chat or resume a session via `devin acp`. Close the session in other Devin clients before resuming it here.
  - Hover over Devin in the provider menu or click the quota ring to see daily or weekly limits from `/usage`. Use the refresh button for a new reading. Reset times are estimates. Quota display requires the native interactive CLI and is unavailable with a WSL bridge.

### Intelligent Conversation
- Context-aware AI coding assistant
- @file reference support for precise code context
- Image sending support for visual requirement description
- Conversation rewind feature for flexible history adjustment
- Enhanced prompts for better AI understanding

### Agent System
- Built-in Agent system for automated complex tasks
- Skills slash command system (/init, /review, etc.)
- MCP server support to extend AI capabilities

### Developer Experience

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/img/illustrations/03-permission-en-dark.webp" />
  <img alt="Permission mode menu (Default, Plan, Agent, Auto, Full Auto) and an Execute Command approval dialog with Allow Once, Always Allow and Deny" src="./docs/img/illustrations/03-permission-en-light.webp" />
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/img/illustrations/02-changes-en-dark.webp" />
  <img alt="Batch Edit Files and Run Command cards from a finished turn, and the Edits panel listing three changed files with Discard All and Keep All" src="./docs/img/illustrations/02-changes-en-light.webp" />
</picture>

- Comprehensive permission management and security controls
- Code DIFF comparison feature
- File navigation and code jumping
- Dark/Light theme switching
- Font scaling and IDE font synchronization
- Internationalization support (auto-switch between Chinese/English)

### Session Management

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/img/illustrations/04-history-en-dark.webp" />
  <img alt="Session history lists for Claude Code and Codex, with starred sessions on top and a title search box" src="./docs/img/illustrations/04-history-en-light.webp" />
</picture>

- History session records and search
- Session favorites
- Message export support
- Provider management (cc-switch compatible)
- Usage statistics analysis

---

## Project Status

The project is under active development with continuous updates. For version history and iteration progress, please read [CHANGELOG.md](CHANGELOG.md)

---

### Collaborative Contributing

See the [contributing guidelines](CONTRIBUTING.md) and the [UI prototype index](docs/prototypes/README.md).

---


## Local Development and Debugging

### 1. Install Frontend Dependencies

```bash
cd webview
npm install
```

### 2. Install ai-bridge Dependencies

```bash
cd ai-bridge
npm install
```

### 3. Debug Plugin

Run in IDEA:
```bash
./gradlew clean runIde
```

### 4. Build Plugin

```sh
./gradlew clean buildPlugin

# The generated plugin package will be in the build/distributions/ directory (package size approximately 40MB)
```

---

## License

MIT

---

## Contributing

Thanks to all contributors who help make IDEA-Claude-Code-GUI better!

<a href="https://github.com/zhukunpenglinyutong/jetbrains-cc-gui/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=zhukunpenglinyutong/jetbrains-cc-gui" alt="Contributors" />
</a>

---

## Sponsor

If this project is helpful to you, you can invite the author to have a KFC or a cup of coffee~

如果这个项目对你有帮助，想请作者吃顿肯德基（KFC）或者喝杯咖啡，都是可以的~

[View Sponsors List →](./SPONSORS.md)

---

## Friendship Link

Thanks for the support and feedback from the friends at [LINUX DO](https://linux.do/). 

Thank you for [AtomGit](https://atomgit.com/zhukunpenglinyutong/idea-claude-code-gui) platform G-Star certification

---

## Acknowledgements

Recently, many bloggers have recommended this project on their own initiative, and I am deeply grateful. Thanks again to bloggers including "沉默的王二", "macrozheng", "JavaGuide", "Java知音", "鲲鹏talk 公众号", and "程序员青戈" for recommending this project. I will keep iterating to make it more comfortable for everyone to use.

---

## Star History

[![Star History](https://star-history.dera.page/svg?repos=zhukunpenglinyutong/jetbrains-cc-gui&type=date&legend=top-left)](https://star-history.dera.page/#zhukunpenglinyutong/jetbrains-cc-gui&type=date&legend=top-left)

<!-- LINK GROUP -->

[github-contributors-shield]: https://img.shields.io/github/contributors/zhukunpenglinyutong/idea-claude-code-gui?color=c4f042&labelColor=black&style=flat-square
[github-forks-shield]: https://img.shields.io/github/forks/zhukunpenglinyutong/idea-claude-code-gui?color=8ae8ff&labelColor=black&style=flat-square
[github-issues-link]: https://github.com/zhukunpenglinyutong/idea-claude-code-gui/issues
[github-issues-shield]: https://img.shields.io/github/issues/zhukunpenglinyutong/idea-claude-code-gui?color=ff80eb&labelColor=black&style=flat-square
[github-license-link]: https://github.com/zhukunpenglinyutong/idea-claude-code-gui/blob/main/LICENSE
[github-stars-shield]: https://img.shields.io/github/stars/zhukunpenglinyutong/idea-claude-code-gui?color=ffcb47&labelColor=black&style=flat-square
[github-mit]: https://img.shields.io/badge/github-MIT-blue?logo=github
