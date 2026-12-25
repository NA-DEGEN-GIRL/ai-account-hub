# AI Account Hub

AI Account Hub는 **지금 쓰는 대화창에서 여러 AI에게 일을 나눠 맡길 수 있도록** 내 AI 계정과 도구를 연결해 주는 개인용 앱입니다.

예를 들어 Codex에서 코드를 작성하다가 이렇게 부탁할 수 있습니다.

> 방금 바꾼 코드를 Claude와 Gemini에게 각각 검토받아 줘. 둘 다 지적한 문제부터 정리하고, 의견이 갈린 부분도 알려 줘.

Codex가 검토할 내용을 골라 Hub를 통해 두 모델에 각각 보내고, 돌아온 답변을 비교해 같은 대화에서 알려 줍니다. 직접 세 앱을 오가며 코드와 답변을 복사할 필요가 없습니다.

## 어떤 일에 쓸 수 있나요?

| 하고 싶은 일 | Hub를 연결하면 |
| --- | --- |
| 로컬 AI와 게임 만들기 | “금화가 돌바닥에 튀는 소리를 만들어 줘”라고 부탁하면 로컬 AI가 내 계정으로 OpenAI Sound에 효과음 생성을 맡깁니다. |
| 캐릭터 디자인 비교하기 | “이 캐릭터를 GPT와 나노바나나로 한 장씩 그려 줘”라고 요청하고 두 결과를 같은 대화에서 비교할 수 있습니다. |
| 녹화 영상으로 버그 찾기 | 영상을 직접 볼 수 없는 AI도 Codex에 화면과 소리가 어긋나기 시작한 시점을 물어보고, 그 답을 바탕으로 코드를 살펴볼 수 있습니다. |

**어떤 계정을 먼저 쓸지도 매번 설명할 필요가 없습니다.** Codex 계정이 두 개라면 대화는 `1번 → 2번`, 영상 분석은 `2번 → 1번` 순으로 정해 둘 수 있습니다. 영상 분석을 시작하기 전에 2번의 사용 한도가 소진된 것으로 확인되면, 사용 가능한 1번 계정으로 넘어갑니다.

Hub는 내 Windows PC나 Ubuntu 서버에서 실행됩니다. 대화하는 앱은 외부 도구 연결(MCP)을 지원해야 합니다. 다른 AI에 맡긴 내용은 해당 서비스로 전송되며, 계정의 사용 한도가 차감되거나 비용이 발생할 수 있습니다.

## 더 알아보기

| 바로가기 | 내용 |
| --- | --- |
| [Windows 데스크톱 앱](docs/desktop.md) | 아이콘으로 실행, 로컬 허브 자동 시작, SSH 서버 연결과 개인 설정 |
| [설치와 운영](docs/operations.md) | Windows 실행, Ubuntu 사용자 서비스, SSH, 프로필과 API 키 |
| [미디어 도구](docs/media.md) | 사운드 생성, 영상 생성·분석, 이미지 생성·편집, 참고 이미지 지정과 작업 복구 |
| [스킬 사용 설명서](docs/skills.md) | 네이티브 자동 선택, Hub MCP 지정, 요청 예시와 설치·업데이트 |
| [기존 라우터](docs/router.md) | 호환 도구 17개, tmux, headless, Grok·Muse·X 검색 |
| [검증 기록](docs/verification.md) | 두 OS의 테스트, 실제 과금 요청, 독립 코드 검토와 제한 |

## 빠른 시작

Windows 데스크톱 앱을 설치했다면 **AI Account Hub** 아이콘을 더블클릭하세요. **이 PC**는 로컬 허브를 자동으로 시작하고, **SSH 연결**은 원격 서버의 허브를 엽니다. 두 환경의 계정과 모델 설정은 각각 유지됩니다. [앱 설치와 연결 설정](docs/desktop.md)

- **계정 전송 → 신규 계정**에서 Codex와 Claude의 파일 로그인 및 개별 선택한 API 키를 Windows에서 SSH 서버로 복사합니다. 키를 복사하려면 **인증 정보 복사**를 켜세요. 서버에서 복사된 키는 처음에 꺼져 있습니다. [전송 방법과 동시 사용 주의사항](docs/desktop.md#계정-전송)
- **계정 전송 → 기존 계정 설정**에서 양쪽의 계정 구성이 같은 서비스를 골라 호출 순서와 저장한 모델·추론 강도를 어느 방향으로든 복사할 수 있습니다. 인증 정보와 계정의 켜짐·꺼짐 상태는 유지됩니다. [설정만 복사하는 방법](docs/desktop.md#기존-계정-설정)
- **계정 추가 → API 키 → 직접 입력**에서 키를 저장합니다. **계정 관리**에서는 키 교체와 삭제, 계정 등록 삭제를 할 수 있습니다. [저장 위치와 삭제 범위](docs/operations.md#계정-삭제)
- **계정 추가 → 로컬 모델**에서 이 기기의 OpenAI 호환 서버 주소를 입력한 뒤 모델을 선택합니다. 같은 서버에 있는 여러 모델을 각각 등록할 수 있습니다. [로컬 모델 설정과 MCP 호출](#로컬-모델)

### 직접 설치하고 실행하기

Windows와 Ubuntu Server에서 한 명의 운영체제 사용자가 쓰는 로컬 앱입니다. Node.js 22.13 이상이 필요하며, 로그인 방식으로 사용할 서비스의 CLI를 설치합니다. Hub에서 영상 분석과 사운드 생성을 쓰려면 Codex CLI와 ChatGPT 로그인이 필요합니다. OpenAI API 키로 이미지 생성·편집만 사용한다면 Codex CLI 없이 실행할 수 있습니다.

저장소에는 관리 화면, 계정 CLI, stdio 및 Streamable HTTP MCP 서버가 함께 들어 있습니다. 이전 계정 관리 프로그램이나 별도 라우터 프로세스 없이 터미널에서 바로 실행할 수 있습니다.

```shell
npm ci --ignore-scripts
node bin/ai-account-hub.js init --adopt
node bin/ai-account-hub.js probe
node bin/ai-account-hub.js serve
```

[로컬 관리 화면](http://127.0.0.1:4765/)을 열면 바로 계정과 호출 순서를 관리할 수 있습니다. v0.5.1부터 Windows와 Ubuntu 모두 브라우저에서 관리 키를 입력할 필요가 없습니다. HTTP MCP에는 별도의 MCP 키가 필요합니다.

**혼자 사용하는 신뢰할 수 있는 컴퓨터에서만 실행하세요.** 서버는 `127.0.0.1`에서만 연결을 받고 브라우저 요청의 출처를 검사합니다. 로컬 포트에 접근할 수 있는 다른 사용자나 프로그램도 설정을 바꿀 수 있습니다. 관리 화면을 LAN이나 인터넷에 공개하지 마세요. Ubuntu에는 [SSH 터널](docs/desktop.md#ssh-연결)로 연결합니다.

`--adopt`는 현재 OS 사용자의 표준 CLI 로그인 경로를 공급자당 하나씩 등록합니다. API 키 계정은 별도 등록합니다. 별도 프로필에서 실행 중인 셸의 CODEX_HOME 등은 상속하지 않습니다. 각 CLI가 자체 인증 파일을 관리합니다. 로그인 문제가 생기면 해당 ID로 로그인한 뒤 다시 검사합니다.

기본 저장소는 `~/.local/state/ai-account-hub`입니다. `AI_HUB_HOME` 또는 `--home`으로 전용 디렉터리를 정할 수 있습니다. 기존 문서 폴더나 저장소 루트를 지정하지 마세요. Windows는 전용 로컬 NTFS 폴더의 ACL을 제한하고 Ubuntu는 소유자 전용 디렉터리를 사용합니다. CLI와 서버는 같은 사용자, 같은 설정 경로에서 실행합니다.

## 로컬 모델

Hub가 실행 중인 기기에서 OpenAI 호환 모델 서버를 시작하세요. **모델 · CLI → 로컬 모델**에서 등록 목록을 확인하고 모델을 추가하거나 편집할 수 있습니다. **계정 → 계정 추가 → 로컬 모델**에서도 등록할 수 있습니다. `http://localhost:8000/v1` 같은 Base URL을 입력한 뒤 모델 목록을 불러오고 Model ID를 선택하세요. 포트와 모델 ID는 사용 중인 서버에 맞게 지정하세요. 서버가 꺼져 있으면 ID를 직접 입력해 미리 저장할 수 있습니다.

- 서버는 로그인이나 API 키 없이 `GET /v1/models`와 `POST /v1/chat/completions`를 지원해야 합니다. **모델 확인**은 목록에 해당 ID가 있는지 검사합니다. 채팅 요청은 별도로 실행됩니다.
- `localhost`는 IPv4와 IPv6 루프백만 사용합니다. 주소를 고정하려면 `127.0.0.1`이나 `[::1]`을 입력하세요. HTTP와 HTTPS 모두 리디렉션을 거부합니다. SSH로 Ubuntu를 관리할 때 주소는 Ubuntu 기준입니다. 로컬 설정은 계정 전송에서 제외됩니다.
- **호출 순서 → 로컬 모델**에서 우선순위를 정하세요. 사용 가능한 모델을 선택하기 전까지만 다음 로컬 항목을 검사합니다. 다른 서비스로 자동 전환하지 않습니다. 호출 ID를 지정하면 해당 항목만, 모델 ID를 지정하면 정확히 일치하는 항목만 사용합니다.
- **계정 추가** 또는 **모델 관리**에서 계정별 기본 추론 강도(`effort`)를 설정할 수 있습니다. **서버 기본값**을 선택하면 Hub가 요청에서 `reasoning_effort`를 생략합니다. 기존 등록도 이 설정을 유지합니다. 서버가 `/v1/models`에 `reasoning_efforts`와 `default_reasoning_effort`를 제공하면 모델별 선택지와 기본값을 표시합니다. 정보가 없으면 서버가 지원하는 값을 확인하고 선택하세요.
- 한 번만 강도를 바꾸려면 `llm_headless_ask` 요청에 `"effort":"high"`처럼 지정하세요. 요청 값, 실제로 선택된 계정의 저장값, 서버 기본값 순으로 적용됩니다. 서버는 요청한 수준을 다른 값으로 바꾸거나 거부할 수 있습니다. 응답의 `requestedEffort`는 Hub가 보낸 값입니다. 서버가 `x-local-llm-reasoning-effort` 헤더로 알려 준 값은 `appliedEffort`에 별도로 표시합니다.

터미널에서 등록할 때는 다음 예시의 주소와 모델 ID를 바꾸세요. 강도도 지정하려면 등록 명령 뒤에 `--effort high` 등을 추가합니다.

```shell
node bin/ai-account-hub.js add local local-01 --base-url http://localhost:8000/v1 --model example-model
node bin/ai-account-hub.js probe local-01
```

MCP의 `llm_headless_ask`에 다음 인자를 전달하면 매번 새 대화로 응답합니다.

```json
{"provider":"local","account":"local-01","markdown":"17과 26의 합을 숫자로만 알려 줘."}
```

로컬 대화에서 Hub는 기본적으로 `max_tokens`를 보내지 않습니다. 서버와 모델의 한도는 적용됩니다. `finish_reason=length`로 응답이 잘리면 `LOCAL_RESPONSE_TRUNCATED` 오류가 발생합니다. 오류의 `details`와 `llm_requests`에서 지정한 한도(`maxTokens`, 미지정 시 `null`), 요청한 추론 강도와 서버가 보고한 적용 강도 및 토큰 수를 확인할 수 있습니다. 서버가 알려주지 않은 수치는 생략합니다. 잘린 응답을 저장하거나 도구를 실행하거나 자동으로 다시 요청하지 않습니다.

이 호출은 텍스트 한 건을 처리하며 tmux, CLI 옵션, 도구 자동 실행을 지원하지 않습니다. 로컬 모델로 Hub 스킬을 사용하려면 도구 호출을 지원하는 클라이언트가 [스킬 문서와 도구](docs/skills.md)를 연결해야 합니다. Hub로 생성하거나 분석하면 허브에 설정한 별도 서비스로 자료가 전송되고 비용이 발생할 수 있습니다.

## 계정과 호출 순서

계정 행의 **계정 관리**에서 두 이름을 각각 수정한 뒤 **이름 저장**을 누르세요. 로그인 이메일은 확인할 수 있는 경우 함께 표시됩니다.

- **표시 이름**은 화면에서 계정을 구분하는 이름입니다. `업무용`, `개인용`처럼 한글로 적을 수 있습니다.
- **호출 ID**는 MCP의 `account`와 CLI에서 씁니다. 새 계정에는 `codex-01`처럼 사용 가능한 ID가 자동으로 제안됩니다. `codex-local`을 `codex-home`으로 바꿔도 두 ID 모두 같은 계정을 가리킵니다. 이전 ID는 다른 계정에 할당할 수 없습니다. 로그인, 세션과 호출 순서는 유지됩니다.

**호출 순서**에서 서비스와 기능을 선택하면 현재 순서가 보입니다. 왼쪽 손잡이를 드래그하거나 **↑** **↓** 버튼으로 옮기고 **변경한 순서 저장**을 누르세요. **제외**는 선택한 기능의 순서에서만 계정을 뺍니다. 계정 등록과 로그인은 유지되며 **추가**로 다시 넣을 수 있습니다.

마지막 계정까지 빼고 **모두 제외하고 저장**을 누르면 해당 기능의 자동 선택이 중단됩니다. 계정을 직접 지정한 호출과 이미 연결된 세션은 유지됩니다. **기본 순서로 복원**을 누르고 저장하면 계정 우선순위에 따라 순서가 자동으로 바뀝니다.

두 번째 계정은 **계정 추가 → 새 로그인 전용 프로필**로 등록한 뒤 목록에서 **로그인 · 관리**를 누르세요. 기존 계정의 **계정 관리**에서도 로그인, 재로그인, 로그아웃을 선택할 수 있습니다. **기본 CLI**에서 로그아웃하면 같은 로그인을 공유하는 프로그램에도 영향을 줍니다. 허브에서만 잠시 제외하려면 **사용 중**을 끄세요. [Windows와 Ubuntu에서 로그인하는 방법](docs/operations.md#로그인-관리)을 참고하세요.

```shell
node bin/ai-account-hub.js add codex codex-02 --priority 10
node bin/ai-account-hub.js login codex-02 --device
node bin/ai-account-hub.js route codex analysis codex-02 codex-local
node bin/ai-account-hub.js route codex sound codex-02 codex-local
node bin/ai-account-hub.js add codex openai-api --key-ref HUB_KEY_OPENAI
node bin/ai-account-hub.js route codex image openai-api codex-02 codex-local
node bin/ai-account-hub.js accounts
node bin/ai-account-hub.js status
```

- `codex`, `claude`, `antigravity`, `grok`, `muse`마다 여러 프로필을 등록할 수 있습니다. CLI에서도 `login ID [--device]`, `relogin ID [--device]`, `logout ID`를 지원합니다. 재로그인은 먼저 로그아웃하며, 중간에 취소해도 기존 로그인이 복구되지 않습니다.
- `chat`, `analysis`, `image`, `video`, `sound`, `search`별 순서는 화면 또는 `route`로 지정합니다. 명시적 순서는 지정된 계정만 사용합니다. 기본 순서는 우선순위 숫자가 작은 계정부터입니다. 동률이면 로그인을 우선하고 같은 과금 방식 안에서는 최초 등록 ID 순으로 정렬합니다. 두 방식을 지원하는 기능에서 로그인과 API 키를 섞어 폴백하려면 순서를 직접 지정하세요. 영상 분석과 사운드 생성에는 Codex 로그인 계정만 등록할 수 있습니다.
- `enable ID`, `disable ID`, `priority ID N`으로 관리합니다. 도구 인수 `account`는 한 계정에 고정합니다. 실행 중인 tmux 세션도 시작 계정에 고정됩니다. 프로필 폴더를 재사용해 다른 사람의 로그인으로 바꾸지 마세요.
- 직접 입력한 API 키는 각 허브 데이터 폴더의 `.private`에 사용자 권한으로 보호된 평문 파일로 저장합니다. 기존 `HUB_KEY_*` 환경 변수 이름으로도 등록할 수 있습니다. 키나 인증 파일의 존재만 확인된 상태는 원격 인증 성공을 의미하지 않습니다. 사용량은 허브의 실행 기록이며 실제 제공사 요금이나 잔여량은 아닙니다.
- 별도 프로필은 사용자의 로그인 구성을 분리합니다. 같은 OS 사용자가 실행하는 CLI에서 적대적인 코드를 격리하는 보안 경계는 아닙니다. 신뢰할 수 있는 로컬 사용자와 MCP 클라이언트 전용입니다.

## 모델과 CLI 관리

상단 **모델 · CLI** 탭 또는 계정 그룹 오른쪽의 **모델 · CLI**를 엽니다. 설정은 지금 연결한 허브의 모든 계정에 적용됩니다. Windows와 Ubuntu는 별도로 저장합니다.

- **업데이트 확인**은 선택한 CLI의 설치 버전과 최신 버전을 비교합니다. **전체 업데이트 확인**으로 다섯 서비스를 한 번에 조회할 수 있습니다. 지원하는 설치 방식에서 새 버전이 확인되면 **업데이트**를 누르고 확인합니다. 사용 중인 서비스는 작업이 끝난 뒤 다시 시도하세요. 설치 후 실제 버전을 다시 읽습니다.
- **기능별 기본값**에서 대화, 영상 분석, 이미지 생성·편집, 영상 생성, X 검색의 모델과 추론 강도(`effort`)를 독립적으로 선택하고 **기본값 저장**을 누릅니다. 새 요청에서 생략한 값에 적용하며, 기존 대화는 유지합니다. 설정을 지우려면 **기본 설정으로 복원** 후 저장합니다.
- Codex의 **이미지 · 로그인**은 이미지 도구를 호출할 모델을 정합니다. **이미지 · API 키**는 Images API에 보낼 GPT Image 버전을 고정하며 추론 강도는 없습니다. Antigravity의 이미지 설정은 내장 이미지 도구를 호출할 Gemini 모델을 정합니다. Nano Banana 버전은 고정되지 않습니다. 모델 설정은 계정 선택과 과금 방식, 폴백 순서를 바꾸지 않습니다. **영상 분석**은 `gpt-6.3-astra`와 지원되는 추론 강도만 선택할 수 있습니다.
- **모델 목록 갱신**은 설치된 CLI와 사용 가능한 키로 모델 정보를 조회합니다. 모델이 추가돼도 저장한 버전은 자동으로 바뀌지 않습니다. [서비스별 조회 방법과 업데이트 범위](docs/operations.md#모델과-cli-관리)를 참고하세요.

## MCP

`node bin/ai-account-hub.js mcp`를 stdio 서버로 지정합니다. `node bin/ai-account-hub.js serve`는 관리 웹과 `http://127.0.0.1:4765/mcp`를 함께 제공합니다. HTTP MCP는 `token mcp`에서 얻은 별도 Bearer 키를 씁니다. 외부에 포트를 공개하지 않고 `ssh -N -L 127.0.0.1:4766:127.0.0.1:4766 hub-host`로 연결할 수 있습니다. `hub-host`는 자신의 SSH 별칭으로 바꾸세요. Ubuntu용 설치 스크립트는 기본 4766 포트를 사용합니다.

로컬 파일은 계정 저장소의 `exchange` 폴더나 운영자가 `AI_HUB_WORKSPACES`에 설정한 경로에서 읽습니다. Windows는 세미콜론, Linux는 콜론으로 여러 루트를 구분합니다. stdio는 현재 작업 디렉터리도 포함합니다. HTTP에서 임의 명령과 작업 폴더 신뢰 승인은 허용되지 않습니다. 관리형 서버는 하나의 상태 경로를 사용합니다. 신뢰된 stdio에서만 `AI_HUB_ALLOW_COMMANDS=1`로 사용자 지정 tmux 실행 명령을 허용할 수 있습니다.

`hub_accounts`는 현재 호출 ID와 기능별로 직접 지정한 순서를 보여 줍니다. [기존 17개 도구와 인수](docs/router.md)의 사용 예시도 참고하세요. 해당 문서에서 기존 실행 파일과 기본 권한을 설명하는 부분은 호환 모드 전용입니다. 관리형 서버는 공급자별 제한된 실행 모드를 사용합니다. `node bin/ai-account-hub.js call TOOL`에 표준 입력으로 JSON 객체 하나를 전달하면 실제 MCP와 같은 스키마로 단건 호출합니다.

## Hub 스킬 사용하기

**스킬 이름만 부르면 현재 대화에서 쓸 수 있는 자체 도구를 우선합니다.** 현재 모델과 도구의 공급자가 일치하고 요청한 기능을 모두 지원해야 합니다. 조건이 맞지 않으면 실행 전에 Hub MCP를 선택합니다. **“Hub MCP로”** 또는 **“허브의 호출 순서대로”**라고 지정하면 처음부터 허브에서 실행합니다. MCP 도구를 직접 호출해도 허브에서 실행합니다.

예를 들어 Antigravity의 Gemini에서 `$hub-imagegen`으로 그림을 요청하면 자체 Nano Banana를 우선합니다. “GPT로”를 붙이면 Hub의 OpenAI를, “Hub MCP로 Gemini를 써 줘”라고 하면 허브에 등록한 Antigravity 계정을 사용합니다. [스킬별 요청 예시와 설치 방법](docs/skills.md)

“Muse와 Grok 둘 다” 또는 “GPT와 나노바나나 각각 한 장씩”이라고 요청하면 결과마다 실행 경로를 따로 정합니다. 두 작업에 각각 사용량이나 비용이 발생할 수 있습니다. 한쪽이 실패해도 성공한 결과는 유지합니다.

## 효과음·환경음·배경음악

[hub-soundgen](skills/hub-soundgen/SKILL.md)에 “어두운 던전을 탐험할 때 쓸 40초짜리 연주곡을 만들어 줘”처럼 요청하세요. GPT에서 공식 Sound 도구를 쓸 수 있으면 현재 로그인을 우선합니다. DeepSeek 등 다른 모델에서는 클라이언트가 요청을 정리해 Hub MCP로 보냅니다. 실제 오디오는 OpenAI Sound가 생성합니다.

놀이공원에서 멀리 들리는 웅성거림이나 관중의 환호처럼 말이 구분되지 않는 배경 소리도 만들 수 있습니다.

Hub에서 사용할 Codex 로그인에 Sound 플러그인을 활성화하고 **호출 순서 → Codex → 사운드 생성**에서 계정 순서를 정합니다. 녹음 도중 연결이 끊기면 같은 허브에서 `sound_status`로 조회하세요. [효과음·환경음·음악 요청과 결과 받기](docs/media.md#사운드-생성)

[기존 녹음 이어 만들기](docs/media.md#기존-녹음-이어-만들기)에는 원래 허브가 실행되는 컴퓨터에서 공식 Sound로 파일을 전송할 수 있는 클라이언트가 필요합니다. 일반 MCP 연결만으로는 이 단계를 완료할 수 없습니다.

## 영상 생성

[hub-videogen](skills/hub-videogen/SKILL.md)은 Muse와 Grok의 자체 영상 생성 기능을 지원합니다. Hub 경로에서는 `video_generate`가 기본적으로 Muse를 먼저 사용하고, 계정을 쓸 수 없거나 미제출이 확인될 때만 Grok으로 넘어갑니다. 시간이 초과되거나 접수 여부가 불분명하면 원래 경로에서 조회합니다. Hub 작업에는 `video_status`를 씁니다. [시작·중간·끝 프레임 지정 예시](docs/media.md#영상-생성)

## 영상 분석과 이미지 생성

[Hub 영상 스킬](skills/hub-video-understanding/SKILL.md)은 요청한 장면과 소리를 실제로 읽을 수 있는 현재 공급자의 영상 도구를 우선합니다. **Hub MCP의 `video_understand`는 Codex 로그인 전용입니다.** 화면과 소리를 살필 때 Video Understanding 플러그인의 `video_view`를 사용하고, `metadata` 모드에서는 `get_metadata`로 길이·해상도·프레임률·오디오 트랙 유무만 확인합니다. **호출 순서 → Codex → 영상 분석**에서 로그인 계정 간 [폴백 순서](docs/operations.md#영상-분석-계정-선택)를 정할 수 있습니다.

Hub MCP로 개요, 특정 장면, 시간 구간 또는 두 영상 비교를 요청할 수 있습니다. 대사·음악·효과음이 중요하면 `audio:true`를 지정하세요. 소리의 시작·종료 시각은 추정치입니다. 작업마다 `idempotencyKey`를 지정하고 연결이 끊기면 `analysis_status`로 조회하세요. 이전 버전의 분석 기록도 같은 도구로 확인할 수 있습니다. [분석 예시와 결과 해석](docs/media.md#codex-video-understanding)

[Hub 이미지 스킬](skills/hub-imagegen/SKILL.md)은 기존 `imagegen`과 별도로 설치합니다. Hub MCP로 실행할 때는 `image_generate`에 참고 이미지를 `referenceImages`로 지정하고, `image_edit`에는 편집할 원본을 `images`의 첫 번째에 넣습니다.

- **Hub 기본값은 OpenAI입니다.** `provider`를 생략하면 `route codex image`의 계정 순서를 따릅니다. OpenAI Images API에서는 편집 마스크도 사용할 수 있습니다.
- **“Hub MCP로 나노바나나를 써 줘”**라고 하면 스킬이 `provider: "gemini"`를 보냅니다. 허브는 `route antigravity image` 순서에 따라 로그인한 `agy`로만 요청합니다. Google API 키나 OpenAI로 자동 전환하지 않습니다.
- **“Hub MCP에서 제미나이로 앞머리와 가슴 장식을 따로 분리해 줘”**라고 하면 같은 원본에서 파츠마다 `image_edit` 작업을 하나씩 실행해 투명 PNG를 요청합니다. 원본에 겹쳐 위치와 가려진 부분을 확인하세요. [MCP 호출 예시와 검수 방법](docs/media.md#gemini와-나노바나나)

## Muse Code

`llm_muse_video`는 기존 텍스트와 `referenceImages` 형식을 그대로 받습니다. [Meta의 Muse Video 2 Keyframes 가이드](https://dev.meta.ai/docs/skills/muse-video-2-guide.md)에 따라 시작·중간·마지막 프레임의 상태를 순서대로 지정할 수 있습니다. 시간과 구도는 **생성 지시**이며 정확한 프레임 고정은 보장되지 않습니다.

> Open directly on @Image1 … reaching the state in @Image2 around 5 seconds … ending on @Image3

```json
{
  "prompt": "Open directly on @Image1 with the door closed, reaching the state in @Image2 around 5 seconds as the door swings open, ending on @Image3.",
  "durationSeconds": 8,
  "referenceImages": [
    {"path": "/srv/frames/closed.png", "role": "First frame"},
    {"path": "/srv/frames/half-open.png", "role": "State at about 5 seconds"},
    {"path": "/srv/frames/open.png", "role": "Last frame"}
  ],
  "idempotencyKey": "door-shot-01"
}
```

이전 영상을 이어 만들려면 선택 입력 `"previous_video":{"path":"/srv/frames/previous.mp4"}` 또는 `"previous_video":{"id":"VIDEO_ID"}`를 사용합니다. Muse Code의 네이티브 `previous_video_path` 또는 `previous_video_id`에 대응합니다. 실제 이어 만들기는 사용 중인 CLI와 구독의 기능에 따라 달라집니다.

영상에 한해 전용 세션 ID로 실행하고 로컬 `muse export --session` 기록에서 도구 호출, 실행, 완료, 결과 ID를 대조합니다. 원본 내보내기 파일은 분석 직후 지웁니다. 공급자 CLI 자체 세션 기록이 남을 수 있습니다. 결과와 `llm_video_status`, 로컬 작업 기록의 `submission.prompt` 및 `submission.imageOrder`는 도구에 전달된 실제 인수입니다. 제공사 내부의 추가 변환은 관찰할 수 없습니다. 기록이 불완전하거나 모호하면 `verified:false`, `null`과 이유를 표시합니다. 에이전트의 설명을 제출 증거로 쓰지 않습니다. 일반 `llm_requests` 목록은 프롬프트를 제외합니다.

과금되는 요청에는 작업마다 고유한 `idempotencyKey`를 지정하고 재조회할 때 같은 키를 쓰세요. 타임아웃이나 출력 손실 시 상태가 `unknown`이면 같은 요청을 새 키로 다시 제출하지 말고 제공자 작업 내역을 먼저 확인하세요. 보관 기한이 지나 파일이 정리된 뒤에도 키는 재사용하지 않습니다.

허브의 Muse·Grok 영상 생성에서 키를 생략해도 입력이 같으면 이전 요청을 재사용합니다. 처리 중인 작업, 완료된 결과와 접수 여부가 불분명한 작업 모두 해당합니다. 같은 입력으로 새 영상을 의도한 경우에만 새로운 `idempotencyKey`를 지정하세요. 기존 독립형 라우터를 사용하는 경우에는 직접 키를 지정해야 합니다.
