# playwright-mcp-dualhead

[English](README.md) | [日本語](README.ja.md) | [简体中文](README.zh-CN.md) | [한국어](README.ko.md) | [Changelog](CHANGELOG.md)

![playwright-mcp-dualhead](./assets/cover.jpg)

**브라우징은 AI에게. 위험한 단계는 사람에게.**

[`@playwright/mcp`](https://www.npmjs.com/package/@playwright/mcp)를 기반으로 만든 MCP 서버입니다. 평소에는 AI가 헤드리스 브라우저에서 작업합니다. 사람이 필요한 단계(로그인, CAPTCHA, 2단계 인증, 되돌릴 수 없는 작업)가 오면 그 단계만 로컬 창이나 휴대폰으로 넘깁니다. 사람이 작업을 마치면 로그인 상태가 AI에게 돌아갑니다.

> 빠른 링크: [개념](#개념) · [데모](#데모) · [AI와 사람의 역할 분담](#ai와-사람의-역할-분담) · [설치 및 설정](#설치-및-설정) · [MCP 도구](#mcp-도구) · [위험할 수 있는 옵션](#위험할-수-있는-옵션) · [보호하는 것과 보호하지 못하는 것](#보호하는-것과-보호하지-못하는-것) · [지원 언어](#지원-언어) · [CLI 레퍼런스](#cli-레퍼런스)

---

## 개념

1. **평소에는 AI, 중요한 순간에는 사람**
   브라우저는 헤드리스로 계속 실행됩니다. 사람의 조작이 필요해지면 Mac에 창이 열리거나 휴대폰용 일회용 URL이 발급됩니다. 두 가지를 동시에 제공하고 먼저 조작한 쪽을 사용할 수도 있습니다.
2. **AI에게 비밀번호를 보여주지 않음**
   비밀번호는 Bitwarden / 1Password에 그대로 두고 입력 직전에만 가져옵니다. 평문은 디스크에도 도구 응답에도 기록하지 않습니다. 저장할 때는 저장하기 전에 사람이 내용을 확인합니다.
3. **확실하지 않으면 멈추고 사람이나 AI에게 확인**
   입력란을 식별할 수 없으면 아무것도 입력하지 않고, 호출한 AI에게 어떻게 할지 묻습니다. 비밀번호가 거부되면 해당 항목은 다시 제출하지 않습니다. 위험한 작업은 사람에게 맡깁니다.
4. **위험할 수 있는 기능은 기본적으로 꺼짐**
   편리하지만 안전성을 낮추는 기능은 시작 옵션으로 명시적으로 켠 경우에만 동작합니다.

---

## 데모

### 1. 휴대폰으로 넘기기 (CDP Screencast + 푸시 알림)

![playwright-mcp-dualhead remote mobile demo](./assets/demo-remote.gif)

*2단계 인증 화면에서 멈추면 ntfy로 일회용 URL이 전송됩니다. 휴대폰에서 조작하고 "완료하고 닫기"를 누르면 로그인 상태가 헤드리스 쪽으로 돌아갑니다.*

### 2. 로컬 창으로 넘기기와 자동 로그인

![playwright-mcp-dualhead demo](./assets/demo.gif)

*`browser_auto_login`이 저장된 정보를 입력하고, 2단계 인증을 위해 로컬 창을 엽니다. 승인한 뒤 "완료하고 닫기"를 누르면 헤드리스 쪽에 동기화됩니다.*

---

## AI와 사람의 역할 분담

| 상황 | AI | 사람 | 서버가 강제하는 것 |
| --- | --- | --- | --- |
| 일반적인 탐색과 조작 | 모두 수행 | — | — |
| 저장된 로그인 | `browser_auto_login` 호출 | — | 비밀번호는 필요할 때 가져오며 응답에서는 마스킹 |
| 입력란을 식별할 수 없음 | 어떤 입력란이 어떤 값 이름에 해당하는지 응답 | — | AI에게 값을 전달하지 않음 |
| CAPTCHA, 2단계 인증, 패스키 | 넘기기를 요청하고 대기 | 로컬 창이나 휴대폰에서 조작 | 원격으로 넘긴 동안에는 AI의 브라우저 조작을 거부 |
| 로그인 오류 표시 | `report_login_failure`로 보고 | 항목 수정 | 수정하고 동기화할 때까지 해당 항목을 제출하지 않음 |
| 직접 로그인한 정보 저장 | — | 확인 후 저장 | 확인하지 않은 내용은 저장하지 않음 |
| 임의 코드 실행 | 사람에게 맡김 | 필요하면 직접 수행 | 도구는 기본적으로 숨겨지며 호출해도 거부 |

---

## 동작 방식

```text
MCP 클라이언트 (stdio / Streamable HTTP)
  └─▶ playwright-mcp-dualhead (상주하는 헤드리스 Chromium)
        ├─ 표준 @playwright/mcp 도구
        ├─ browser_auto_login ─┬─ 저장된 입력란 기록 → 이름 일치 → AI에게 문의
        │                      ├─ 제출 전 횟수 제한, 제출 후 거부 여부 확인
        │                      └─ CAPTCHA / 정보 없음 / 중지됨 ──┐
        ├─ handoff_to_human ◀──────────────────────────────────┘
        │     ├─ local : Mac에 화면이 보이는 브라우저 열기 (잠금 중에는 사용 안 함)
        │     ├─ remote: 일회용 URL로 헤드리스 화면을 휴대폰에 스트리밍
        │     └─ auto  : 둘 다 제공하고 먼저 사용한 쪽을 채택
        │     종료 시: 쿠키와 localStorage 동기화, 비밀번호 입력란 비우기
        ├─ report_login_failure (항목 중지만 가능하며 해제는 불가)
        └─ sync_credentials (Bitwarden / 1Password에서 비밀번호 없는 인덱스 생성)
```

---

## 기능

### 사람에게 넘기기 (`handoff_to_human`)
- **로컬 창**: 헤드리스 쪽의 쿠키와 `localStorage`를 가진, 화면이 보이는 브라우저(`960×620`)를 엽니다. Mac이 잠겨 있으면 열지 않습니다.
- **휴대폰**: 24바이트 난수로 만든 일회용 URL(유효 시간 60~900초, 한 번에 기기 한 대)이 AI가 사용 중인 바로 그 페이지를 보여줍니다. 휴대폰 화면 너비에 맞춰지며, 작업이 끝나면 원래대로 돌아옵니다.
- **먼저 조작한 쪽 우선 (`auto`)**: 두 가지를 동시에 제공하고 먼저 사용한 쪽을 유지합니다.
- **알림**: `--notify-webhook`은 URL을 ntfy / Discord / Slack / 범용 웹훅으로 보냅니다. ntfy 링크는 잠금 화면 알림에서 바로 열립니다.
- **외부 접속**: Tailscale Serve(`--remote-url`) 또는 Cloudflare Quick Tunnel(`--remote-tunnel cloudflare`).
- **거부**: 휴대폰 페이지에는 "거부" 버튼이 있습니다. 이유(계정이 없음 / 지금은 확인할 수 없음 / 로그인하지 않고 계속 진행 / 모르는 요청임 / 사이트가 로그인을 거부함)를 고르고 메모를 덧붙일 수 있습니다. URL은 더 이상 동작하지 않고 아무것도 저장되지 않으며, AI에게는 다음 도구 호출 때 알려줍니다.
- *제한 사항*: 휴대폰으로 넘긴 동안에는 로컬 기기의 패스키와 카메라를 사용할 수 없습니다. 필요하면 `target: "local"`을 지정하세요.

### 비밀번호 관리자 연동
- **자동 로그인 (`browser_auto_login`)**: URL의 호스트 이름으로 항목을 고르고 입력 직전에 비밀번호를 가져옵니다. 1단계 및 2단계 화면 로그인을 지원합니다. 계정이 여러 개라면 `id`(`MCP_KEY`, 항목 이름, 이메일 등) 또는 `--pick`으로 선택합니다.
- **입력란이 세 개 이상인 양식**: 직접 로그인한 내용을 저장하면, 채워진 입력란(값은 제외하고 이름만)이 `mcp_form`에 기록됩니다. 회사 ID 같은 추가 값은 숨김 사용자 지정 필드에 저장합니다. 다음부터는 자동으로 입력됩니다.
- **확인 입력란**: "비밀번호 다시 입력" 입력란은 이름으로 식별하여 같은 값을 채웁니다.
- **저장과 덮어쓰기**: 직접 로그인할 때 입력한 값은 메모리에만 기억합니다. 로그인이 끝나면 "저장 내용 확인" 버튼이 나타납니다. 확인 화면에서 내용을 확인한 뒤 저장합니다. 기존 항목은 덮어쓰지만 메모, TOTP, 직접 만든 사용자 지정 필드는 유지됩니다.
- **계정 등록 (`browser_register_account`)**: 입력란 목록과 페이지의 제약 조건(문자 종류, 길이, 규칙 문구)을 AI에게 전달하면 AI가 입력할 값을 돌려줍니다. 서버가 비밀번호를 생성하고, 입력하기 전에 Bitwarden에 "(미확인)"으로 저장합니다. AI는 비밀번호를 보지 않습니다. 양식 제출은 AI가 하며, 성공을 확인하면 `confirm`을 호출해 "(미확인)"을 제거합니다. 입력 후 페이지에 표시되는 오류 문구는 AI에게 돌려주어 입력을 고칠 수 있게 합니다.
- **2단계 인증 코드 (`--allow-totp`)**: 비밀번호가 통과된 뒤 인증 앱 코드 입력란이 나타나면, 비밀번호 관리자에서 코드를 가져와 한 번 입력합니다. SMS 및 이메일 코드는 대상이 아닙니다.
- **사용 기록**: 자동 로그인, 2단계 인증, 넘기기, 저장, 등록 이벤트를 인덱스와 같은 폴더의 `playwright-usage-log.jsonl`에 기록합니다. 값은 기록하지 않습니다. `usage-log`로 확인합니다.
- **재동기화 (`sync_credentials`)**: 항목을 추가한 직후에도 AI가 호출해 인덱스를 갱신할 수 있습니다.
- **잠금 해제**: Bitwarden이 잠겨 있으면 macOS 입력 대화 상자로 잠금을 해제합니다. 임시 세션 키만 키체인에 저장합니다.

### 안전장치
- **계정 잠김 방지**: 제출한 뒤에도 비밀번호 입력란이 남아 있으면 거부된 것으로 간주합니다. 해당 항목은 수정하고 동기화할 때까지 다시 제출하지 않습니다. 제출은 항목당 15분 동안 최대 3회로 제한됩니다.
- **AI에게 문의**: 입력란을 식별할 수 없으면 번호를 매긴 입력란 목록과 값 이름만 AI에게 전달하고, AI가 어떻게 할지 답합니다.
- **오류 보고**: 로그인 후 오류가 보이면 AI가 `report_login_failure`로 해당 항목을 중지합니다.
- **넘기는 동안의 보호**: 원격으로 넘긴 동안에는 읽기를 포함한 AI의 브라우저 조작을 거부합니다. 끝나면 페이지의 비밀번호 입력란을 비운 뒤 AI에게 제어를 돌려줍니다.
- **넘기기 전 새로 열기 (`--handoff-reload`, 기본 켜짐)**: AI가 페이지에서 코드를 실행했다면, 원격으로 넘기기 전에 같은 URL을 다시 열어 심어진 스크립트를 제거하고, 그 코드가 연 탭을 닫습니다.
- **비밀 정보 보호 (`--protect-secrets`, 기본 켜짐)**: 어느 탭이든 비밀번호가 들어 있는 동안의 `browser_evaluate`, 비밀번호가 보이는 상태의 스크린샷, 비밀번호 입력란에 대한 `browser_type` / `browser_fill_form` / `browser_press_key` / `browser_drop`, 마스킹을 거치지 않는 파일 출력(`filename`)을 거부합니다. 확인할 수 없는 대상(스냅샷 ref가 아닌 모든 지정 방식)도 거부합니다. AI가 코드를 실행한 페이지는 자동 로그인이나 등록 전에 다시 열고, 그 코드가 연 탭은 닫습니다.

### 공유 브라우저 Streamable HTTP 모드 (`--http-port`)
- Bearer 인증을 사용하는 HTTP MCP 서버로 시작합니다(`--api-key-file`은 핫 리로드를 지원합니다).
- 모든 세션이 브라우저 하나를 공유합니다. 호출할 때마다 연결을 끊는 클라이언트도 탭과 쿠키가 유지됩니다.
- 시작할 때 `User-Agent`를 최신 안정 버전 Chrome에 맞춥니다(`--no-auto-ua`로 비활성화).

---

## 위험할 수 있는 옵션

아래 옵션은 모두 기본적으로 비활성화되어 있습니다(마지막 행의 두 옵션은 기본적으로 켜져 있는 보호 기능을 끕니다). 어떤 동작을 하는지 이해한 뒤에만 사용하세요.

| 옵션 | 가능해지는 것 | 위험 |
| --- | --- | --- |
| `--handoff-prefill local` | 직접 로그인으로 전환할 때 로컬 창에 저장된 값을 미리 입력(제출하지 않음) | 로컬 화면에서 누군가 사이트의 "비밀번호 표시"를 누르면 보임 |
| `--handoff-prefill all` | 휴대폰으로 넘길 때도 미리 입력 | **URL을 아는 사람은 누구나 CAPTCHA만 풀면 로그인할 수 있음** |
| `--allow-unsafe-code` | `browser_run_code_unsafe`를 공개(이 컴퓨터에서 임의 코드 실행) | AI가 셸에 준하는 권한을 가짐. 다른 안전장치도 우회할 수 있음 |
| `--allow-totp` | 자동 로그인 중 2단계 인증 코드 입력 | **비밀번호 관리자를 사용할 수 있는 사람은 누구나 2단계 인증도 통과할 수 있음**. 두 번째 인증 요소의 가치가 대부분 사라짐 |
| `--remote-tunnel cloudflare` | 일회용 URL을 인터넷에 공개 | URL이 유출되면 누구나 열 수 있음. Tailscale Serve 권장 |
| `--protect-secrets off` / `--handoff-reload off` | 기본적으로 켜져 있는 보호 기능을 끔 | AI가 다시 페이지를 통해 비밀번호를 읽을 수 있게 됨 |

미리 입력하는 경우에도 거부된 항목과 재시도 한도에 도달한 항목은 ID만 입력합니다. 입력란을 식별할 수 없으면 아무것도 입력하지 않습니다.

---

## 지원 언어

| 언어 | 코드 | README |
| --- | --- | --- |
| English (영어) | `en` | [README.md](README.md) |
| 日本語 (일본어) | `ja` | [README.ja.md](README.ja.md) |
| 简体中文 (중국어 간체) | `zh-CN` | [README.zh-CN.md](README.zh-CN.md) |
| 한국어 | `ko` | [README.ko.md](README.ko.md) |

- **번역되는 범위**: 넘기기 화면, 대화 상자, 데스크톱 및 웹훅 알림, 비밀번호 관리자에 저장하는 항목의 메모. MCP 도구 설명, 도구 결과, CLI 출력은 영어입니다.
- **시작할 때**: `--lang`, `PLAYWRIGHT_DUALHEAD_LANG`, 로캘(`LC_ALL` / `LANG`) 순으로 적용하며, 모두 없으면 영어입니다. `zh_TW` 같은 중국어 번체 로캘은 지원하지 않아 영어가 적용됩니다. `--lang zh`는 `zh-CN`을 선택합니다.
- **원격 넘기기 페이지**: URL 옆의 목록에서 언어를 선택할 수 있습니다. 해당 페이지와, 서버가 실행되는 동안 이후의 넘기기에 적용됩니다. 로컬 창과 macOS 대화 상자는 시작할 때의 언어를 유지합니다.
- **로그인 양식**: 입력란과 버튼은 영어, 일본어, 중국어(간체 및 흔히 쓰는 번체 단어), 한국어 문구로 인식합니다.
  - 「验证码」나 「인증번호」라고만 표시된 입력란은 대개 문자 메시지나 이미지 인증용이므로, `--allow-totp`는 페이지에 인증 앱이 언급된 경우에만 입력합니다.
- 중국어와 한국어의 번역 및 키워드는 **원어민의 교정을 거치지 않았습니다**. 수정 제안을 환영합니다.

---

## 요구 사항

- **Node.js** `>= 20`
- 자동 로그인용(선택): [Bitwarden CLI (`bw`)](https://bitwarden.com/help/cli/) 또는 [1Password CLI (`op`)](https://developer.1password.com/docs/cli/)

---

## 설치 및 설정

### 1. 최소 설정 (stdio)

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": ["-y", "playwright-mcp-dualhead", "--storage-state", "/path/to/storage.json"]
    }
  }
}
```

### 2. 비밀번호 관리자 인덱스 만들기

AI가 사용해도 되는 항목만 담은 전용 폴더 / Vault(기본 이름: `For Playwright MCP`)를 만든 다음, 비밀번호가 없는 인덱스를 동기화합니다.

```bash
npx playwright-mcp-dualhead sync-1password --vault "For Playwright MCP"
bw login && npx playwright-mcp-dualhead sync-bitwarden --folder "For Playwright MCP"
```

둘 다 실행하면 같은 인덱스에 병합됩니다. 이후에는 MCP 도구 `sync_credentials`로도 갱신할 수 있습니다.

### 3. 자동 로그인을 켜고 시작하기

```bash
npx playwright-mcp-dualhead \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json \
  --credentials-file ~/.config/playwright-mcp-dualhead/credentials.json
```

### 4. 상시 실행하고 휴대폰으로 넘기기

```bash
npx -y playwright-mcp-dualhead \
  --http-port 8789 --api-key-file ~/.config/playwright-mcp-dualhead/api-keys \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json \
  --credentials-file ~/.config/playwright-mcp-dualhead/credentials.json \
  --handoff-mode auto --remote-url https://your-host.ts.net:8444 --remote-port 8790 --remote-ttl 900 \
  --notify-webhook https://ntfy.sh/your-secret-topic
```

### 5. 미리 로그인해 두기 (`save-storage`)

```bash
npx playwright-mcp-dualhead save-storage https://example.com --storage-state ~/.config/playwright-mcp-dualhead/storage.json
```

### 6. 프로그램에서 사용하기

```js
import { startMcpServer } from 'playwright-mcp-dualhead';

await startMcpServer({
  storageStatePath: '/path/to/storage.json',
  credentialsPath: '/path/to/credentials.json',
  lang: 'en',
});
```

---

## MCP 도구

표준 `@playwright/mcp` 도구(`browser_run_code_unsafe` 제외)에 더해, 이 서버는 다음 도구를 제공합니다.

| 도구 | 설명 | 주요 인수 |
| --- | --- | --- |
| `handoff_to_human` | 현재 페이지를 사람에게 넘김. 끝나면 동기화하고 돌아옴 | `reason?`, `url?`, `waitTimeoutSeconds?`, `target?` (`auto` / `local` / `remote`) |
| `browser_auto_login` | 저장된 정보로 로그인. 실패하면 사람에게 넘김 | `id?`, `pick?`, `fields?` ("Login fields need your help"라는 응답을 받은 뒤에만), `waitTimeoutSeconds?` |
| `report_login_failure` | 로그인 오류가 표시된 항목을 중지(해제 불가) | `message?` |
| `sync_credentials` | Bitwarden / 1Password에서 인덱스를 다시 생성 | `provider?`, `folder?`, `vault?`, `waitTimeoutSeconds?` |
| `browser_register_account` | 계정 등록. 서버가 비밀번호를 생성해 저장하고, 제출은 AI가 수행 | 인수 없음(입력란 목록 표시) → `fields`, `loginId?`, `passwordRules?`, `newPassword?` → `confirm: true` |

`browser_auto_login`, `report_login_failure`, `sync_credentials`는 `--credentials-file`을 지정한 경우에만 공개됩니다. `browser_register_account`는 여기에 더해 Bitwarden CLI를 사용할 수 있는 경우에만 공개됩니다. 서버는 MCP `instructions`를 통해 AI에게 이 흐름을 안내합니다.

---

## 보호하는 것과 보호하지 못하는 것

**보호하는 것**
- 비밀번호를 평문으로 디스크(인덱스, 로그, 명령 인수)에 기록하지 않습니다. `bw`에는 stdin 또는 환경 변수로 전달합니다.
- 도구 응답에 포함된 비밀번호 입력란의 값과, 처리한 모든 비밀번호는 `<secret>password</secret>`로 바꿉니다.
- 잘못된 비밀번호를 반복해서 제출하지 않습니다.
- 확인하지 않은 내용은 비밀번호 관리자에 저장하지 않습니다.

**보호하지 못하는 것**
- **이 서버는 완전한 방어벽이 아닙니다.** 신뢰할 수 있는 AI 클라이언트만 연결하세요.
- 로컬 창으로 넘기고 페이지를 다시 연 뒤에도 Service Worker는 남습니다. 다시 열면 입력 중이던 내용과 SPA 상태는 사라집니다.
- `browser_evaluate`가 입력란에 값을 써넣는 것(비밀번호 입력란이 비어 있을 때)은 막을 수 없습니다.
- 비밀번호 입력란이 없는 페이지로 이동하는 거부는 감지할 수 없습니다. 양식이 8초 넘게 남아 있는 로그인은 거부로 집계합니다(`reset-login-guard`로 해제).
- AI가 이 서버 밖의 셸이나 브라우저를 가지고 있으면 일회용 URL을 열 수 있습니다.

**권장 운영 방법**
- AI가 사용할 수 있는 항목은 전용 폴더 / Vault로 제한합니다.
- HTTP 모드에서는 항상 Bearer 키를 설정합니다.
- 휴대폰으로 넘기기는 Tailscale Serve(tailnet 내부 전용)와 비공개 ntfy 토픽으로 운영합니다.

---

## CLI 레퍼런스

### 하위 명령

| 명령 | 설명 |
| --- | --- |
| `serve` *(기본)* | stdio MCP 서버를 시작. `--http-port`를 설정하면 Streamable HTTP 서버를 시작 |
| `sync-1password` | 1Password에서 비밀번호 없는 인덱스를 동기화(`--vault <name>` / `--all-vaults`, `--json-out <path>`, `--no-merge`) |
| `sync-bitwarden` | Bitwarden에서 비밀번호 없는 인덱스를 동기화(`--folder <name>`, `--json-out <path>`, `--no-merge`, `--no-keychain`, `--write-secrets-env --out <path>`) |
| `unlock-bitwarden` | Bitwarden 잠금을 해제하고 임시 `BW_SESSION`만 macOS 키체인에 저장 |
| `lock-bitwarden` | Bitwarden CLI를 잠그고 키체인에서 `BW_SESSION`을 삭제 |
| `set-1password-token` | `OP_SERVICE_ACCOUNT_TOKEN`을 macOS 키체인에 저장 |
| `clear-1password-token` | macOS 키체인에서 `OP_SERVICE_ACCOUNT_TOKEN`을 삭제 |
| `save-storage <url>` | 대화형 브라우저(`playwright codegen`)를 열고 쿠키 / `localStorage`를 미리 저장 |
| `reset-login-guard [<item name or id>]` | 항목 하나 또는 전체의 자동 로그인 중지를 해제(`--credentials-file <path>`, 생략하면 CLI의 기본 인덱스) |
| `usage-log [--tail <n>]` | 사용 기록을 표시(기본은 최근 50건, `--credentials-file <path>`) |

### 서버 옵션

| 옵션 | 설명 |
| --- | --- |
| `--storage-state <path>` | 쿠키와 `localStorage`를 읽고 저장하는 위치(`chmod 600`) |
| `--credentials-file <path>` | 비밀번호 없는 인덱스 JSON을 지정해 `browser_auto_login` / `sync_credentials`를 활성화 |
| `--handoff-prefill <off\|local\|all>` | 직접 로그인할 때 저장된 값을 미리 입력하는 범위(기본: `off`). [위험할 수 있는 옵션](#위험할-수-있는-옵션) 참고 |
| `--allow-unsafe-code` | `browser_run_code_unsafe`를 공개(기본: 비활성화). [위험할 수 있는 옵션](#위험할-수-있는-옵션) 참고 |
| `--allow-totp` | 2단계 인증 코드를 자동 입력(기본: 비활성화). [위험할 수 있는 옵션](#위험할-수-있는-옵션) 참고 |
| `--handoff-reload <on\|off>` | 원격으로 넘기기 전에 페이지를 다시 열기(기본: `on`) |
| `--protect-secrets <on\|off>` | 비밀번호를 읽어낼 수 있는 AI 조작을 거부(기본: `on`) |
| `--bitwarden-file <path>` | `--credentials-file`의 하위 호환 별칭 |
| `--bitwarden-folder <name>` | 서버 실행 중 `sync_credentials`가 사용하고, 직접 로그인의 저장 대상이 되는 기본 Bitwarden 폴더 |
| `--1password-vault <name>` | 서버 실행 중 `sync_credentials`가 사용하는 기본 1Password Vault |
| `--secrets <path>` | 선택적 dotenv 파일(`@playwright/mcp`의 가림 처리 및 로컬 재정의용) |
| `--output-dir <path>` | 스냅샷과 콘솔 로그의 출력 디렉터리 |
| `--user-agent <ua>` | 명시적으로 지정하는 `User-Agent` 문자열 |
| `--no-auto-ua` | 최신 Chrome `User-Agent` 자동 가져오기를 비활성화 |
| `--pick <newest\|oldest>` | `id`를 생략했고 여러 계정이 일치할 때의 선택 정책(기본: `newest`) |
| `--wait-timeout <sec>` | `handoff_to_human`의 유휴 시간 제한(초)(`5–45`, 기본: `20`) |
| `--lang <en\|ja\|zh-CN\|ko>` | 넘기기 화면, 대화 상자, 알림의 언어(기본: `LANG`에서 자동 감지. [지원 언어](#지원-언어) 참고) |
| `--handoff-mode <auto\|local\|remote>` | 넘기기 방식(`--remote-url` / `--remote-tunnel`을 설정하면 기본값은 `auto`) |
| `--remote-url <https://...>` | 일회용 원격 URL(`/s/<token>`)의 공개 기본 URL. 예: Tailscale Serve |
| `--remote-tunnel <none\|cloudflare>` | 터널 기능(`cloudflare`는 임시 `cloudflared tunnel --url`을 자동으로 시작) |
| `--remote-port <port>` | 원격 넘기기용 HTTP/WebSocket 포트(`0`은 빈 포트를 자동 선택) |
| `--remote-bind <host>` | 원격 넘기기 HTTP 서버의 바인드 주소(기본: `127.0.0.1`) |
| `--remote-ttl <sec>` | 일회용 원격 URL의 유효 시간(`60–900`, 기본: `300`) |
| `--notify-webhook <url>` | 원격 URL이 발급되면 알릴 웹훅(`ntfy.sh`, Discord, Slack, 범용 JSON) |
| `--http-port <port>` | stdio 대신 `<port>`에서 공유 브라우저 Streamable HTTP MCP 서버를 시작 |
| `--http-host <host>` | HTTP 모드의 바인드 주소(기본: `127.0.0.1`) |
| `--http-path <path>` | HTTP 모드의 MCP 엔드포인트 경로(기본: `/mcp`) |
| `--health-endpoint <path>` | HTTP 모드의 상태 확인 경로(기본: `/healthz`) |
| `--api-key-file <path>` | HTTP 모드의 Bearer 키 파일(한 줄에 키 하나, `mtime`이 바뀌면 핫 리로드) |
| `--api-key <token>` | HTTP 모드의 단일 Bearer 키 |
| `--no-notify` | OS 데스크톱 알림을 비활성화 |
| `--no-startup-unlock` | MCP 시작 시 Bitwarden 자동 잠금 해제 대화 상자를 비활성화 |

### 환경 변수

| 변수 | 용도 |
| --- | --- |
| `PLAYWRIGHT_STORAGE_STATE` | `--storage-state`의 기본 경로 |
| `PLAYWRIGHT_CREDENTIALS_FILE` | `--credentials-file`의 기본 경로(호환: `PLAYWRIGHT_BITWARDEN_FILE`) |
| `PLAYWRIGHT_SECRETS_FILE` | `--secrets`의 기본 경로(호환: `PLAYWRIGHT_MCP_SECRETS_FILE`) |
| `PLAYWRIGHT_OUTPUT_DIR` | `--output-dir`의 기본 경로 |
| `PLAYWRIGHT_AUTOLOGIN_DEFAULT_PICK` | `--pick`의 기본값(`newest` / `oldest`) |
| `PLAYWRIGHT_HANDOFF_WAIT_SECONDS` | `--wait-timeout`의 기본 유휴 시간 제한(초) |
| `PLAYWRIGHT_DUALHEAD_LANG` | 표시 언어(`en` / `ja` / `zh-CN` / `ko`) |
| `PLAYWRIGHT_HANDOFF_MODE` | `--handoff-mode`의 기본값(`auto` / `local` / `remote`) |
| `PLAYWRIGHT_REMOTE_URL` / `PLAYWRIGHT_REMOTE_TUNNEL` | 원격 공개 기본 URL / 터널 설정 |
| `PLAYWRIGHT_REMOTE_PORT` / `PLAYWRIGHT_REMOTE_BIND` / `PLAYWRIGHT_REMOTE_TTL_SECONDS` | 원격 HTTP 바인드 포트, 주소, 유효 시간(`60–900`) |
| `PLAYWRIGHT_NOTIFY_WEBHOOK` | `--notify-webhook`의 기본 URL |
| `PLAYWRIGHT_HANDOFF_PREFILL` | `--handoff-prefill`의 기본값(`off` / `local` / `all`) |
| `PLAYWRIGHT_ALLOW_UNSAFE_CODE` | `1`로 설정하면 `--allow-unsafe-code`와 동일 |
| `PLAYWRIGHT_ALLOW_TOTP` | `1`로 설정하면 `--allow-totp`와 동일 |
| `PLAYWRIGHT_HANDOFF_RELOAD` / `PLAYWRIGHT_PROTECT_SECRETS` | `--handoff-reload` / `--protect-secrets`의 기본값(`on` / `off`) |
| `PLAYWRIGHT_NO_STARTUP_UNLOCK` | `1`로 설정하면 시작 시 Bitwarden 잠금 해제 요청을 건너뜀 |
| `BITWARDEN_FOLDER_NAME` / `BW_BIN` / `BW_SESSION` | Bitwarden 대상 폴더(`sync-bitwarden`, `sync_credentials`, 직접 저장의 기본값) / 바이너리 경로 / 세션 키 |
| `ONEPASSWORD_VAULT` / `OP_BIN` / `OP_SERVICE_ACCOUNT_TOKEN` | 1Password 대상 Vault(`sync-1password`와 `sync_credentials`의 기본값) / 바이너리 경로 / Service Account 토큰 |

---

## 변경 이력 및 라이선스

- 변경 이력: [CHANGELOG.md](CHANGELOG.md)
- 라이선스: [MIT](LICENSE)
