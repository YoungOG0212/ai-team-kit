# ai-team-kit

[![CI](https://github.com/YoungOG0212/ai-team-kit/actions/workflows/test.yml/badge.svg)](https://github.com/YoungOG0212/ai-team-kit/actions/workflows/test.yml)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org/)
[![零依賴](https://img.shields.io/badge/dependencies-0-blue)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](./LICENSE)

[English](./README.md) | **繁體中文** | [更新紀錄](./CHANGELOG.md)

一套可攜式、零外部依賴的多 AI Agent 協作套件，支援 **Antigravity**、**Claude Code**、**Codex**、**Cursor**、**OpenCode**、**Windsurf**、**Cline**、**GitHub Copilot**，以及任何相容 `~/.agents/skills/` Agent Skills 標準的開發環境。

> **白話簡介**：平常只靠單一 AI 做所有事，容易遇到高階額度燒太快、自己審自己漏看盲點、跑到一半沒額度斷線、帶去公司用又怕誤傳機密的問題。`ai-team-kit` 讓你當下打開的任何一個 AI 自動成為**專案總管**——把核心難題交給高階模型、重複量大的工作分派給平價 API、自動優先由**不同廠牌 AI 交叉審查**、妥善處理重試與額度交接，並在公司機密專案加上防外送門禁。

---

## 核心功能

- **零依賴 & 全跨平台**：純 Node.js（≥ 18），完整支援 Windows（PowerShell 5.1+ / CMD）、macOS 與 Linux（GitHub Actions CI 橫跨三平台 × Node 18/20/22）。
- **硬性範圍稽核（`delegate --scope`，`exit 44`）**：動手派工前後自動快照 git 狀態，揪出允許範圍外的檔案改動（`[SCOPE_VIOLATION]`），並支援 `--revert-out-of-scope` 安全撤回越界修改（保留派工前原有的未提交改動）。檔名一律照字面比對（Next.js 的 `app/[id]/` 不會誤傷其他檔案）。被 git 忽略的檔案（如 `.env`）被改到會回報，但不會撤回（git 裡沒有它的原始版本）。所以測試或建置工具在允許範圍外寫出的被忽略檔案（如 `.eslintcache`、`*.log`）也會被列出，可多加一個 `--scope "*.log"` 放行；被忽略的資料夾**裡面**（`node_modules/`、`dist/`）的改動偵測不到。如果 worker 改了 `.git/config`、hooks 或 `info/attributes`，稽核會在執行 git 之前停下，什麼都不撤回。撤回時絕不直接刪除：每個要撤回的檔案都會先移動或複製到 `.ai/scope-backup/<時間>/`（`[SCOPE_BACKUP]`），因為執行期間的改動可能是別人做的。worker 是 Claude Code 時，kit 會讀 worker 自己的對話紀錄；範圍外的改動若紀錄顯示 worker 沒寫過（且它沒執行任何 shell 指令），只會回報、不會撤回。派工執行期間，主控不要在同一個資料夾裡寫檔。
- **輕量執行紀錄（`runs`）**：每次 `run-cli` / `run-api` 都會在 `~/.config/ai-team-kit/runs.jsonl` 記一行（供應商、模型、結束代碼、耗時、token 用量，**不記**提示詞與回答），可用 `ai-team-kit runs` 查看最近紀錄。
- **一鍵體檢（`doctor`）& 結構化 `--json` 輸出**：執行 `ai-team-kit doctor` 一次檢查 Node、設定檔、本機 runtime、各 Agent Skill 版本漂移、CLI/環境變數與目前目錄政策；核心指令皆支援 `--json` 輸出標準化信封。
- **設定檔驅動（`personal` / `work` / `work-copilot`）**：將通用的協作技能與本機 CLI、API 端點、環境變數徹底分離（`~/.config/ai-team-kit/config.json`），換電腦或進公司只需切換 Profile。*註：Profile 僅負責切換預設 Provider，真正的企業合規阻擋由 `.ai-team.json` 執行。*
- **企業合規護欄（`.ai-team.json`）**：在啟動任何 CLI 或發出任何 HTTP 請求*之前*，硬性阻擋未授權或外部 Provider（回傳 `exit 43`、`[POLICY_BLOCKED]`）。採嚴格 schema 驗證，欄位拼錯或型別錯誤一律 fail-closed 拒放。
- **異廠交叉審查（絕不自產自審）**：當主控廠牌已知時（Claude Code、Codex、Gemini CLI，或有帶 `--host-model` 的主控），`run-cli review` 會改用已安裝的**不同廠牌**審查者。找不到，或用 `--provider` 指定了同廠牌審查者時，會以 `[SELF_REVIEW_BLOCKED]`（exit 2）拒絕審查。多模型主控（Antigravity、Copilot、Cursor 等）必須帶 `--host-model <它正在用的模型>` 或 `--provider`。加上 `--allow-self-review` 可以在警告後放行。
- **效能與 Token 節約**：
  - OpenAI 相容 API 的 `batch` 模式支援 `--context-file`，把共用型別/範本固定在 `system` 前綴，並先單獨送出第 1 檔暖機，最大化命中 **Prefix Cache**（例如 DeepSeek Context Cache）。
  - 審查支援 `review --path` 精準限定目錄、自動排除任意層級的 lockfile 與 minified 檔案、內建 256 KB diff 上限與只讀 `--max-turns` 輪數限制。
  - Windows 上透過 `reg.exe` 直接讀取使用者環境變數（約 15ms，避開 PowerShell 約 400ms 冷啟動）。
- **自動重試 & 主控協調同級額度替補（`exit 42`）**：
  - **Worker 自動重試**：`run-api` 遇到暫時性 `429` 限流最多自動重試 2 次（依 `Retry-After`，上限 30 秒）、`5xx` 自動重試 1 次；硬性額度/餘額不足（`402`、`insufficient_quota`）立刻中止並回傳 `exit 42`，`429` 重試耗盡仍失敗時也會回傳 `exit 42`。中斷的批次任務可用 `--skip-existing` 續跑。
  - **主控同級替補**：收到 `exit 42` 時，由**主控 Agent** 依 `ai-team` Skill 規則切換至同等級備援模型（或寫入 `.ai/HANDOFF.md` 暫停），不會由底層默默降級犧牲品質。

---

## 誰當主控？怎麼自動分工？

- **主控（總管）**：**你當下正在對話的 AI 就是主控**（安裝時已自動綁定對應的 `--host`，例如 `--host antigravity`、`--host claude`）。
- **任務分流**：主控依 `ai-team` 分工手冊自動判斷——小改動自己做完；前端 UI 與複雜核心交給 `cli-worker`（高階主力）；大量單元測試、重複 CRUD/型別、Mock、i18n 交給 `api-worker`（低成本 API）；最後由主控整合、跑測試與補文件。
- **品質審查**：跑 `review` 會比對廠牌（`vendor`），自動改選不同廠牌的審查者；多模型主控要帶 `--host-model`，工具才知道它是哪一家。

---

## 快速開始

### 方式 A：透過 `npx` 一行安裝（直接從 GitHub）
```bash
npx github:YoungOG0212/ai-team-kit install
```

### 方式 B：Clone 後本機安裝
```bash
git clone https://github.com/YoungOG0212/ai-team-kit.git
cd ai-team-kit
node bin/cli.cjs install
```

安裝器會自動偵測本機已安裝的 Agent 環境，將穩定版執行檔複製到 `~/.config/ai-team-kit/runtime/`（不受 `npx` 清理快取影響），把三個通用 Skill（`ai-team`、`cli-worker`、`api-worker`）裝進對應目錄，並在尚未存在時初始化 `~/.config/ai-team-kit/config.json`。

| Agent 環境 | Skills 安裝路徑 | 備註 |
| :--- | :--- | :--- |
| Agent Skills 通用標準 | `~/.agents/skills` | 預設必定安裝。**現行 Codex 官方直接讀取此路徑。** |
| Antigravity | `~/.gemini/config/skills` | 同時偵測 `~/.gemini/antigravity`。 |
| Claude Code | `~/.claude/skills` | |
| Codex（舊版路徑） | `~/.codex/skills` | 僅在明確指定 `--targets codex` 時安裝，避免重複顯示。 |
| Cursor | `~/.cursor/skills` | |
| OpenCode | `~/.config/opencode/skills` | |
| Windsurf | `~/.codeium/windsurf/skills` | |
| Cline | `~/.cline/skills` | |
| GitHub Copilot | `~/.copilot/skills` | |

若要完整移除，執行 `node bin/cli.cjs uninstall`（只會刪除帶有 `ai-team-kit` 安裝標記的目錄，絕不誤刪其他人的同名 Skill；加上 `--remove-config` 可一併刪除設定檔）。

### 裝好之後的前 5 分鐘

1. **給 API worker 一把金鑰。** 預設的 `personal` profile 透過 `DEEPSEEK_API_KEY` 使用 DeepSeek。依你的系統設定這個環境變數（Windows 可執行 `setx DEEPSEEK_API_KEY "<你的金鑰>"`，再開一個新的終端機），或在 `~/.config/ai-team-kit/config.json` 改用其他供應商。
2. **一次檢查全部：** `node bin/cli.cjs doctor`，把它列在 issues 的項目修好。
3. **確認兩種 worker 都能回應：** `node bin/cli.cjs run-api status` 和 `node bin/cli.cjs run-cli status`。
4. **透過你的 AI 使用，不用自己下指令。** 在專案裡打開 Claude Code、Codex、Cursor 等工具，直接用白話說，例如「*請另一個 AI 審查我的改動*」或「*用便宜的 API 幫 src/utils 寫單元測試*」，已安裝的 Skill 會自己選指令。
5. **公司專案？** 在專案根目錄放一個 `.ai-team.json`（見[專案級合規護欄](#專案級合規護欄ai-teamjson)），再用 `node bin/cli.cjs policy --cwd <專案>` 確認有生效。

### 實際範例：異廠交叉審查怎麼跑

以下是本專案一次真實的協作流程——主控（Antigravity / Google）剛重構完 `lib/run-api.cjs`，你只用白話說一句：「*合併前請另一家 AI 幫我審查這次重構。*」

1. **主控 Agent 自動呼叫 `run-cli review`**（Skill 內已自動帶入 `--host antigravity`）：
   ```bash
   node ~/.config/ai-team-kit/runtime/bin/cli.cjs --host antigravity run-cli review \
     --host-model gemini-4-neon-high \
     --cwd /path/to/ai-team-kit \
     --focus "確認重構前後的行為完全等價"
   ```
2. **Claude Code（Anthropic）以唯讀模式審查 git diff**，揪出主控自己漏掉的邊界回歸：
   ```text
   找到 1 個實質行為改變，其餘重構與原本行為一致。

   ## Finding
   1. HTTP 200 回傳 `null` 時，現在會被當成「空內容成功」而不是錯誤。
      （`lib/run-api.cjs`：`json.choices` 被改成了 `json?.choices`。）
      - 改前：代理伺服器回傳 HTTP 200 + `null` 會拋出 TypeError，worker 回報失敗。
      - 改後：回傳 `{ content: '', finishReason: 'stop' }`，搭配 `--out` 可能會寫出空檔卻回 exit 0。
      - 最小修法：讀取 `json.choices` 前先明確拒絕非物件的 JSON body。
   ```
3. **主控修正問題並補上單元測試**。事後執行 `ai-team-kit runs` 可以看到精簡紀錄（完全不存程式碼或提示詞）：
   ```text
   time                 command         provider  model  result  time taken
   2026-12-10 18:11:26  run-cli review  claude    -      ok      57.7s
   ```

---

## 常用指令

```bash
# 一鍵檢查本機環境、Skill 版本與專案政策健康度
node bin/cli.cjs doctor --cwd /path/to/repo

# 查看本機偵測到的 CLI、環境變數與目前 Profile（可加 --json 輸出結構化格式）
node bin/cli.cjs status --json

# 在家用、公司 Proxy、僅 Copilot 訂閱三種 Profile 間切換
node bin/cli.cjs profile list
node bin/cli.cjs profile use work
node bin/cli.cjs profile use work-copilot

# 列出對指定目錄生效的所有合規政策（.ai-team.json）
node bin/cli.cjs policy --cwd /path/to/repo

# 實測 CLI Worker 與 API Worker 連線狀態
node bin/cli.cjs run-cli status
node bin/cli.cjs run-api status

# 查看本機紀錄中最近 20 次執行
node bin/cli.cjs runs

# 禁止 Claude Code worker 自己再開子代理
node bin/cli.cjs run-cli ask --no-subagents --prompt "..."

# 在同一個 session 追問上一位審查者，並列出可以接續的 session
node bin/cli.cjs run-cli ask --resume last --prompt "第 2 點再解釋一下。"
node bin/cli.cjs sessions
```

> **子代理**：Claude Code worker 可能會自己再開子代理，花更多 token，也更難追查它做了什麼。加上 `--no-subagents`，或在 `config.json` 該供應商設定 `"allowSubagents": false`，就會禁用 Claude 的子代理工具（`Task` / `Agent`）。Codex 和 Copilot 沒有對應的開關：工具會印出 `[SUBAGENT_WARN]`，照原樣執行。

> **主控 Agent 逾時提醒**：`run-cli delegate` 最長可執行 10 分鐘，`review` / `ask` 最長 5 分鐘。許多 Agent 的預設終端機工具約 2 分鐘就會逾時，內建 Skill 已提示主控調高 timeout 或改放背景執行。

---

## API 請求的額外欄位（DeepSeek 思考模式）

API provider 可以在每次請求加上額外欄位：`requestBody` 用在 `status`、`chat`、`batch`，`reasonRequestBody` 用在 `reason`。這些欄位會合併進請求，但不會蓋掉 `model`、`messages`、token 上限和 `temperature`。DeepSeek 已經沒有獨立的推理模型（`deepseek-chat` 和 `deepseek-reasoner` 在 2026-07-24 停用）；`deepseek-flash` 預設會思考，要用 `thinking` 開關，所以預設的 `personal` profile 是：

```json
"deepseek": {
  "baseUrl": "https://api.deepseek.com",
  "apiKeyEnv": "DEEPSEEK_API_KEY",
  "defaultModel": "deepseek-flash",
  "reasonModel": "deepseek-flash",
  "requestBody": { "thinking": { "type": "disabled" } },
  "reasonRequestBody": { "thinking": { "type": "enabled" } },
  "external": true
}
```

請求要求思考時（`thinking.type: "enabled"` 或有 `reasoning_effort`），不會送 `temperature`，逾時也改用較長的推理時間。已經存在的 `config.json` 不會被改寫：如果你的設定還寫著 `deepseek-chat` 或 `deepseek-reasoner`，請照上面修改。想要更深的推理，可以把 `reasonModel` 改成 `deepseek-v4-pro`，或在 `reasonRequestBody` 加上 `"reasoning_effort": "max"`。

## 執行紀錄（Run Log）

每次 `run-cli` / `run-api` 都會在 `~/.config/ai-team-kit/runs.jsonl` 加一行：時間、指令、供應商、模型、結束代碼、耗時、token 用量和專案資料夾名稱。提示詞、檔案內容和回答**一律不記**。用 `node bin/cli.cjs runs` 看最近幾次（`--limit <n>` 預設 20，設 `0` 會列出目前檔案裡的全部紀錄；可加 `--json`）。檔案超過 5 MB 會自動換新檔。要關掉紀錄，在 `config.json` 最外層設 `"logRuns": false`，或設環境變數 `AI_TEAM_NO_LOG=1`。

## worker 不能寫入的地方

背景模式的 worker 無法請求授權，被權限規則拒絕的寫入就直接不會發生。Claude Code 把自己的資料夾（`~/.claude/`，或 `CLAUDE_CONFIG_DIR`）底下的所有檔案都視為敏感位置，背景模式下一律拒絕寫入。

- worker 是 Claude Code、且 `--cwd` 在那個資料夾裡時，`run-cli delegate` 會在啟動 worker 之前就停下：`[WORKER_BLOCKED]`，exit `45`。請在那個資料夾外的副本裡派工再把結果複製回去、自己寫，或改用 Codex / Copilot worker。加 `--allow-protected-cwd` 可強制執行（適用於允許寫入的 Claude Code 版本）。
- `--scope` 在專案的 `.claude/` 資料夾裡時，只會印出 `[WORKER_WARN]` 並照常執行。
- Claude Code `delegate` 跑完後，kit 會讀 worker 的對話紀錄。如果有寫入被拒絕、且 worker 在專案裡什麼都沒改（`--scope` 內沒有改動），就以 `[WORKER_BLOCKED]`（exit `45`，`--json` 裡有 `blockedWrites`）結束，而不是成功或 `44`。部分寫入被拒、其他有寫成：印出 `[WORKER_WARN]`。

## 接續同一個 worker 對話（`--resume`）

用 **Claude Code** 或 **Copilot** 當 worker 時，每次 `review` / `ask` / `delegate` 都會由工具指定一個 session id，印出 `[SESSION] <id>`（`--json` 輸出裡是 `sessionId`），並記在 `~/.config/ai-team-kit/sessions.jsonl`（只記 id、供應商、資料夾和時間，不記提示詞和回答，保留最近 200 筆）。之後用 `run-cli ask --resume <id|last>` 或 `run-cli delegate --resume <id|last>` 接回去：worker 還記得 diff 和它自己的審查結果，追問時只需要送出新問題。

- `last` 是目前資料夾（或 `--cwd`）裡最新的 session；也可以給 id 的前 8 碼以上。用 `ai-team-kit sessions` 列出全部。
- 會沿用該 session 的供應商和資料夾。指定不同的 `--provider` 或 `--cwd` 會被拒絕（exit `2`），因為 Claude Code 是依資料夾保存 session 的。
- 權限是每次執行各自決定：`ask --resume` 是唯讀，`delegate --resume` 可以寫檔，`--scope` 照常檢查；每次執行也都會檢查 `.ai-team.json`。
- `review` 一律開新的 session。Codex worker 暫時不能接續（參數還沒實際驗證過），對它用 `--resume` 會 exit `2`。

## 異廠交叉審查（Cross-Vendor Review）

安裝到各個 Agent 的 Skill 都會在呼叫指令中帶入 `--host <runtime>`（例如 `~/.claude/skills` 內嵌 `--host claude`）。當主控廠牌已知（Claude Code → Anthropic、Codex → OpenAI、Gemini CLI → Google）且預設審查者屬於同一廠牌時，`run-cli review` 會自動切換為設定檔裡第一個**已安裝**的不同廠牌 `cliProviders` 並印出 `[CROSS_VENDOR]`；若找不到任何已設定且已安裝的不同廠牌工具，則會以 `[SELF_REVIEW_BLOCKED]` 和 exit 2 拒絕審查，並列出有設定但沒安裝的 CLI（例如 `codex`）。用 `--provider` 明確指定同廠牌審查者，也會被同樣拒絕。`doctor` 也會對有設定但沒安裝的 CLI 發出警告。

**多模型主控**（Antigravity、Copilot、Cursor、Windsurf、Cline、OpenCode）可以跑任何一家的模型，光看主控是誰判斷不出廠牌。它們要帶上自己正在用的模型，工具再從模型名稱判斷廠牌：

```bash
node bin/cli.cjs --host copilot run-cli review --host-model claude-sonnet-5.5 --path src/api
```

也可以用環境變數 `AI_TEAM_HOST_MODEL`。這類主控沒帶 `--host-model`（也沒用 `--provider` 指定審查者）時，審查會被拒絕，因為沒人能確定是不是自產自審。加上 `--allow-self-review` 會把這些拒絕改成 `[SELF_REVIEW_WARNING]` 警告後繼續；只在你明確接受同廠牌審查時使用。

Provider 的廠牌優先取自 `vendor` 欄位，其次依模型名稱自動推斷（支援像 Copilot 這樣單一 CLI 切換多廠模型的工具：`claude-*` → anthropic、`gpt-*`/`o*` → openai、`gemini-*` → google），最後依 `kind` 推斷。也可以透過 `--host <runtime>` 或環境變數 `AI_TEAM_HOST` 手動指定。

**Copilot 的模型名稱**要看 Copilot 方案：公司方案能用的模型，個人方案不一定有，反過來也一樣。用到不能用的模型時，會以 `[MODEL_UNAVAILABLE]` 失敗。`doctor` 會提醒每一個「指定了模型、但還沒在這個帳號上確認過」的 Copilot provider；實際跑成功之後，在該 provider 加上 `"modelVerified": true` 就不會再提醒。

**用 Antigravity CLI（`agy`）當審查者。** `personal` Profile 內建一個指定 Gemini 模型的 `agy` provider，所以 Claude Code 當主控、又沒裝 Codex 時，`run-cli review` 會把 diff 交給 Antigravity 審查。Windows 用 `irm https://antigravity.google/cli/install.ps1 | iex` 安裝，再執行一次 `agy` 用 Google 帳號登入。`agy` 也能跑 Claude 模型：`defaultModel` 要維持 `gemini-*`（`agy models` 會列出可用名稱），否則就不算不同廠牌；沒有指定模型時，`doctor` 會提醒。執行方式是 `agy -p`，`review` / `ask` 加 `--mode plan`，`delegate` 加 `--mode accept-edits`。agy 沒有硬性的唯讀開關，所以 `review` / `ask` 跑完後會用 git 檢查：只要有檔案被改動，就以 `[SCOPE_VIOLATION]`（exit 44）失敗並列出這些檔案。工具不會自動還原，因為審查要跑好幾分鐘，這段時間的改動可能是你自己做的；請用 `git diff` 檢查。背景模式的 agy 會拒絕執行指令，接著什麼都不回答、仍然 exit 0；kit 會把這種情況回報為 `[NO_OUTPUT]`（exit 1）。高強度的 Gemini 審查可能要好幾分鐘，所以 `agy` 預設的 `timeoutMs` 是 15 分鐘。

---

## 專案級合規護欄（`.ai-team.json`）

在公司專案根目錄（或統一放在上層目錄如 `~/work/` 涵蓋底下所有公司專案）放置一份 `.ai-team.json`：

```json
{
  "allowExternalApi": false,
  "blockedProviders": ["deepseek"],
  "allowedProviders": ["company-proxy", "ollama"],
  "allowedHosts": ["llm-proxy.internal.example", "127.0.0.1:11434"]
}
```

| 欄位 | 型別 | 說明 |
| :--- | :--- | :--- |
| `allowExternalApi` | boolean | 設為 `false` 時，阻擋所有 `external: true` 或網址非本機 / 不在 `allowedHosts` 的 Provider。CLI Provider（Claude Code / Codex / Copilot）一律視為外部服務，設定檔裡的 `"external": false` 對它們無效。 |
| `blockedProviders` | string[] | 永遠封鎖的 Provider。API Provider 比對名稱；CLI Provider 比對名稱**或** `kind`（`claude` / `codex` / `copilot` / `agy`），所以 CLI Provider 改名後一樣會被擋下。 |
| `allowedProviders` | string[] | 若有設定，只允許名單內的 Provider 執行。API Provider 比對名稱；CLI Provider 只比對 `kind`（列出 `copilot` 即允許 `copilot-coder`、`copilot-reviewer` 等），CLI 無法冒用名單上的名稱。 |
| `allowedHosts` | string[] | 若有設定，API Base URL 必須符合名單：可寫 `host`（不限 port）或 `host:port`（精確比對）。 |
| `root` | boolean | 設為 `true` 時停止繼續往上層目錄搜尋，不再套用父層資料夾的政策。 |

強制執行機制：
- **逐層疊加檢查**：從工作目錄（以及每一個 `--file` / `--context-file` / `--prompt-file` 所在目錄）一路往上到檔案系統根目錄，**每一份** `.ai-team.json` 都必須放行才能執行；透過 `git worktree` 建立的分身目錄也會繼承主 checkout 裡（即使未 commit）的政策。
- **CLI worker 連子資料夾一起檢查**：CLI Agent 能讀取工作目錄底下的所有檔案，所以 `run-cli` 也會套用 `--cwd` 底下每個子資料夾裡的 `.ai-team.json`，以及每個 `review --path` 所在位置的政策。git 看得到的政策檔（已 commit 或未追蹤）一定會找到；另外還會逐一走訪資料夾，找出非 git 資料夾與被 git 忽略的資料夾裡的政策。走訪時會略過真實的 `.git`、`node_modules`、`.ai` 資料夾內容，最多看 20,000 個項目；提前停止時會在 stderr 印出 `[POLICY_SCAN_TRUNCATED]`，之後的連結與被 git 忽略的政策就不會檢查（請改用範圍較小的 `--cwd`）。`run-api` 只會送出你指定的檔案，所以當 `--file` / `--context-file` 位於某個子資料夾時，才會套用該資料夾的政策。可用 `ai-team-kit policy --cwd <dir>` 查看這兩類政策。
- **Symbolic Link / Junction 防護**：每個路徑（工作目錄、每個指定檔案，以及 CLI worker `--cwd` 底下的 symlink / junction，略過 `.git`、`node_modules`、`.ai`）都會同時從原始位置與解析後的真實位置檢查，因此無法靠 symlink 或 junction 繞過受保護資料夾的政策。*（硬連結共用同一 inode，無法透過 `realpath` 偵測。）*
- **CLI 身分檢查**：CLI Provider 的 `command` 若是另一個已知 CLI、與 `kind` 不符（例如 `kind: "codex"` 但 `command: "claude"`），一律拒絕執行。
- **Fail-Closed 預設封鎖**：JSON 語法錯誤、拼錯的未知欄位（如 `blockedProvider`）或型別錯誤（如 `"false"` 字串）一律直接封鎖所有呼叫。以 `$` / `_` 開頭的欄位與 `description` 可作為註解保留。
- 當任何政策生效時，一律禁止使用 `--base-url` 覆蓋目標網址。

任何被政策攔截的呼叫都會立刻結束並回傳退出碼 **`43`（`[POLICY_BLOCKED]`）**。

> **Profile 不等於合規政策**：切換到 `work` 或 `work-copilot` 只會改變預設 Provider（例如 `work` 預設仍包含外部 CLI `claude`），不會自動封鎖外送。若要在公司專案啟用硬性阻擋，務必搭配 `.ai-team.json`。另請注意：`allowExternalApi: false` 一律阻擋所有 CLI Provider，即使列在 `allowedProviders` 也不會放行；若專案允許特定外部 CLI，請設 `allowExternalApi: true`，並在 `allowedProviders` 列出它的 kind（例如 `["copilot", "company-proxy"]`）。

> **API Provider 名稱只是標籤**：`allowedProviders` / `blockedProviders` 比對的是使用者設定檔裡的 API Provider 名稱，使用者可以自行修改。若要限制資料能送到**哪裡**，請設定 `allowedHosts`（或 `allowExternalApi: false`），這兩項檢查的是實際網址。

> **這是安全帶，不是物理鎖。** 此政策能硬性攔截 `ai-team-kit` 自身的所有 Worker 並約束 Agent 遵守規範，但無法防止人為或 Agent 直接把檔案貼進對話框或用 `curl` 外送。如需最高等級隔離，請搭配公司網路層防火牆使用。

---

## 退出碼（Exit Codes）

| 退出碼 | 含義 |
| :--- | :--- |
| `0` | 執行成功 |
| `1` | 執行失敗（`batch` 模式下表示至少有一個檔案失敗） |
| `2` | 參數或設定錯誤（包含 review diff 超過上限） |
| `42` | `[QUOTA_EXCEEDED]` — 額度/餘額不足，或重試後仍持續限流 |
| `43` | `[POLICY_BLOCKED]` — 遭 `.ai-team.json` 合規政策攔截 |
| `44` | `[SCOPE_VIOLATION]` — `run-cli delegate --scope` 偵測到範圍外檔案改動。若 worker 本身失敗或逾時，保留它自己的代碼（`1`/`42`/`124`），範圍檢查結果照樣印出 |
| `45` | `[WORKER_BLOCKED]` — Claude Code `delegate` 無法寫入：`--cwd` 在 `~/.claude/` 裡（執行前就檢查），或 worker 嘗試的寫入全被拒絕、什麼都沒改。優先於 `44` |
| `124` | CLI Worker 執行逾時（可用 `--timeout-ms` 或 Provider 的 `timeoutMs` 調高） |

---

## 開發與測試

```bash
npm test
```

所有測試僅使用 Node.js 內建的 `node:test` 與本地 mock OpenAI HTTP server——完全離線，無需網路或任何 API Key。

---

## 授權條款

MIT
