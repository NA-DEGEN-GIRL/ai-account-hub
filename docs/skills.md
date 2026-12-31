# Account Hub 스킬 사용하기

**스킬 이름만 부르면 자동 선택, “Hub MCP로”를 붙이면 허브에서 실행합니다.** 어느 쪽이든 스킬이 요청을 정리하고, 참고 자료의 역할을 보존하고, 결과를 검토하는 절차는 같습니다.

| 스킬 | 자동 선택 시 우선하는 현재 대화의 기능 | Hub MCP로 실행할 때 |
| --- | --- | --- |
| [hub-imagegen](../skills/hub-imagegen/SKILL.md) | GPT의 ImageGen 또는 Gemini의 Nano Banana | 기본 OpenAI. Gemini를 지정하면 Antigravity(`agy`) 로그인 사용 |
| [hub-videogen](../skills/hub-videogen/SKILL.md) | Muse 또는 Grok의 자체 영상 생성 | 기본 Muse. 제출 전 사용 불가가 확인될 때만 Grok으로 전환 |
| [hub-audio-understanding](../skills/hub-audio-understanding/SKILL.md) | 현재 모델이 녹음의 실제 소리를 들을 수 있는 오디오 입력 | 기본 Codex Astra. Gemini를 지정하면 Antigravity Neon. [예시](media.md#오디오-분석) |
| [hub-video-understanding](../skills/hub-video-understanding/SKILL.md) | 현재 모델과 같은 공급자의 영상 분석 도구. 소리를 물으면 실제 오디오도 읽어야 함 | ChatGPT로 로그인한 Codex의 Video Understanding 전용 |
| [hub-soundgen](../skills/hub-soundgen/SKILL.md) | GPT에서 사용 가능한 공식 OpenAI Sound | Codex 로그인으로 효과음·환경음·오리지널 연주곡 생성과 이어 만들기 |
| [hub-x-search](../skills/hub-x-search/SKILL.md) | Grok 세션에서 쓸 수 있는 실제 X 검색 도구 | [`llm_x_search`](router.md#x-search)로 X 공개 글과 첨부 자료 검색 |

## 요청하면 언제 바로 실행하나요?

“허브로 포스터 한 장 만들어 줘”라고 하면 설정된 경로에서 바로 생성합니다. API 키 사용이나 구독 한도 차감만을 이유로 다시 묻지 않습니다. “두 모델로 한 장씩”이면 각각 한 장을 만들고, “안 되면 다른 모델로”라면 한 장만 만듭니다. “얼마야?”나 “가능해?”라는 질문만으로는 실행하지 않습니다.

사용자가 정한 수량·비용·계정·외부 전송 제한을 지킵니다. 꺼진 계정을 켜거나 호출 순서를 바꾸지 않습니다. 결과가 불확실한 작업은 먼저 조회합니다. 클라이언트나 공급자의 별도 권한 확인은 해당 환경의 설정을 따릅니다.

## 실행 경로 고르기

스킬을 읽은 클라이언트가 도구를 호출하기 전에 결정합니다. **네이티브**는 현재 대화에서 같은 공급자의 도구를 현재 로그인으로 쓰는 방식입니다. 클라이언트가 모델과 도구의 공급자를 모두 확인할 수 있고 첨부 자료와 요청한 기능을 전부 처리할 수 있어야 합니다. 스킬이 설치돼 있거나 도구 이름이 `imagegen`인 것만으로는 부족합니다. 조건에 맞는 자체 도구가 없으면 허용된 Hub 경로를 찾습니다.

| 이렇게 요청하면 | 이렇게 동작합니다 |
| --- | --- |
| `$hub-x-search` NASA가 어제 X에 올린 아르테미스 소식 찾아 줘. | 내 시간대의 어제를 UTC 검색 범위에 맞추고 게시 시각을 다시 확인합니다. 날짜와 원문 링크를 함께 보여 줍니다. |
| `$hub-x-search` **Hub MCP로** 이 트윗에 첨부된 사진을 저장해 줘. | 해당 게시물 주소만 조회합니다. 사진을 저장한 경우 Hub를 실행한 컴퓨터의 파일 경로를 알려 줍니다. |
| `$hub-imagegen` 찻잔을 그려 줘. | 자체 도구가 있는 GPT 환경이면 ImageGen, Antigravity의 Gemini라면 Nano Banana를 사용합니다. |
| `$hub-imagegen` **GPT를 써서** 그려 줘. | OpenAI를 지정합니다. Gemini에서 요청하면 Hub의 OpenAI 경로를 사용합니다. |
| `$hub-imagegen` **Hub MCP로** 그려 줘. | Gemini에서 요청해도 허브의 기본 OpenAI 계정 순서를 따릅니다. 허브의 Nano Banana를 원하면 “Hub MCP로 Gemini를 써 줘”라고 지정하세요. |
| `$hub-videogen` 이 세 장을 시작, 5초, 끝에 써서 10초 영상으로 만들어 줘. | 세 장의 역할과 시점을 모두 지원하는 Muse·Grok 자체 도구를 우선합니다. [프레임 지정 방법](media.md#영상-생성) |
| `$hub-videogen` **Muse 우선, 안 되면 Grok으로** 6초 영상을 만들어 줘. | Hub의 자동 순서로 한 편을 요청합니다. Muse가 접수했을 가능성이 있으면 Grok으로 넘기지 않습니다. |
| `$hub-videogen` **Grok 우선, 안 되면 Muse로** 만들어 줘. | Grok을 먼저 선택합니다. 제출 전에 사용할 수 없다는 사실이 확인될 때만 Muse로 전환합니다. 허브에서는 공급자별로 고정하며 역순 자동 폴백은 없습니다. |
| `$hub-audio-understanding` 대사 3개를 **허브에서 GPT와 Gemini 둘 다** 들어 보고 비교해 줘. | 각 공급자에 같은 파일과 질문을 한 번씩 보냅니다. 누락 구간과 모델별 차이를 구분합니다. |
| `$hub-audio-understanding` 긴장이 풀리는 재회 장면에 이 대사가 어울려? | 장면을 알려 주고 들리는 호흡과 강세를 근거로 얼마나 어울리는지 살핍니다. 어긋나면 더 가까운 해석을 설명합니다. |
| `$hub-audio-understanding` 블라인드로 먼저 듣고 제작 의도와 비교해 줘. | 청취 모델에 대본과 의도를 숨기고, 돌아온 첫인상을 의도와 대조합니다. 이 비교에는 추가 청취가 필요하지 않습니다. |
| `$hub-video-understanding` **허브의 codex-02 계정에서만** 이 영상의 소리가 끊기는 시각을 찾아 줘. | 해당 호출 ID의 로그인으로만 분석합니다. 사용할 수 없으면 이유를 알려 줍니다. |
| `$hub-video-understanding` **Gemini와 GPT 둘 다** 확인해 줘. | Gemini의 자체 영상 도구가 있는 환경이라면 Gemini는 그 도구로, GPT는 Hub의 Codex로 분석할 수 있습니다. Hub에서만 두 공급자를 쓰는 조합은 지원하지 않습니다. |
| `$hub-soundgen` 어두운 RPG 던전용 배경음악을 40초 만들어 줘. | GPT와 공식 Sound가 함께 있으면 현재 세션에서 생성합니다. DeepSeek에서는 클라이언트가 Hub를 통해 OpenAI Sound에 음악을 요청합니다. |
| `$hub-soundgen` **Hub MCP로** 금화가 돌바닥에 떨어지는 짧은 효과음을 만들어 줘. | GPT에서도 허브의 사운드 계정 순서를 사용합니다. [입력과 출력 파일](media.md#사운드-생성) |
| `$hub-soundgen` 관중석에서 들리는 웅성거림과 환호를 만들어 줘. | 개별 단어가 구분되지 않는 경기장 환경음을 만듭니다. |
| `$hub-soundgen` 방금 만든 숲의 환경음을 8초 더 이어 줘. | 기존 작업의 마지막 소리부터 이어 만듭니다. 허브 작업에는 [같은 컴퓨터의 공식 Sound 파일 전송 기능](media.md#기존-녹음-이어-만들기)도 필요합니다. |

- **“허브로 실행”, Hub 호출 ID, Hub 호출 순서, 특정 Hub 도구 지정**은 모두 Hub를 선택합니다. 앱에서 설정한 계정 순서와 모델 기본값은 Hub 경로에 적용됩니다. 네이티브 로그인과 Hub 계정은 다를 수 있습니다.
- **“네이티브로만”, 특정 공급자·계정, 비용이나 외부 전송 제한**은 그대로 지킵니다. 자체 도구도 파일을 외부로 보낼 수 있습니다. 조건을 동시에 만족할 수 없으면 실행 전에 멈춥니다.
- **“둘 다”**는 결과 두 개를 요청한다는 뜻입니다. 먼저 양쪽의 지원 여부를 확인하고 각각 실행 경로를 고릅니다. 예를 들어 GPT에서 “GPT와 나노바나나로 한 장씩”을 요청하면 네이티브 ImageGen과 Hub의 Gemini를 함께 쓸 수 있습니다. 각각 비용이 발생할 수 있습니다.
- **“로그인 계정만”**을 요청하면 API 키가 포함된 경로를 제외합니다. 이미지에서 `provider: "codex"`는 OpenAI를 선택하며 유료 API 키도 사용할 수 있습니다. 로그인 전용이면 호출 순서를 확인하거나 로그인 계정의 호출 ID를 지정합니다. 마스크처럼 API 전용 기능을 요청하면 설정된 API 경로를 사용할 수 있습니다. 로그인만 쓰라는 조건과 충돌하면 실행 전에 알려 줍니다.
- **영상 길이와 해상도만** 필요하면 허용된 로컬 파일 도구를 우선합니다. Hub에서는 메타데이터만 요청해도 원본과 소리가 OpenAI로 전송될 수 있습니다.

### 중간에 끊겼을 때

원래 실행한 곳에서 진행 상황을 확인하세요. 네이티브 작업은 해당 서비스의 기록에서, Hub 작업은 같은 서버에서 원래 작업 키로 [상태를 조회](media.md#재조회와-중복-방지)합니다. 시간 초과, 접수 여부 불명, 거부, 결과 누락 시 자동으로 다시 제출하거나 경로를 바꾸지 않습니다. 두 작업 중 하나만 실패했다면 완료된 결과는 유지합니다.

## 처음 설정하기

클라이언트에 [스킬을 설치](#클라이언트에-설치하거나-업데이트하기)하거나 [MCP 리소스에서 지침을 읽도록](#mcp에서-직접-읽기) 설정하세요. 로컬에 설치한 스킬은 자체 도구만으로도 사용할 수 있습니다. Hub 실행과 폴백에는 [Account Hub MCP 연결](media.md#mcp-연결)이 필요합니다. **MCP 도구를 직접 호출하면 항상 서버에서 실행됩니다.** 서버가 클라이언트의 네이티브 기능을 대신 선택하지 않습니다.

## Codex에서 로컬 MCP 연결하기

클라이언트에 이 허브를 이미 연결했다면 스킬 설치 단계로 넘어가세요. 처음 연결할 때는 [Codex의 MCP 설정](https://learn.chatgpt.com/docs/extend/mcp)에 따라 현재 프로필의 `config.toml`에 아래 항목을 추가할 수 있습니다. 같은 서버 이름이 이미 있으면 중복 등록하지 마세요. 기존 `llm-router` 설정을 변경할 필요는 없습니다.

```toml
[mcp_servers.account-hub]
command = "node"
args = ["C:/src/ai-account-hub/bin/ai-account-hub.js", "mcp"]
tool_timeout_sec = 1800
```

첫 번째 인수를 설치된 허브의 실제 절대 경로로 교체하세요. Ubuntu에서는 `/srv/projects/ai-account-hub/bin/ai-account-hub.js` 같은 경로를 씁니다. 릴리스마다 설치 폴더가 달라지면 업데이트 후 이 경로도 확인하세요. 별도 데이터 폴더를 쓰는 경우 인수를 `["/path/to/bin/ai-account-hub.js", "--home", "/path/to/hub-data", "mcp"]`처럼 지정합니다.

로컬 stdio 연결은 별도 토큰 없이 같은 사용자의 허브 데이터를 공유합니다. 영상 생성이 오래 걸릴 수 있어 도구 호출 제한 시간을 예시에서 30분으로 설정했습니다. 클라이언트를 다시 열고 `account-hub`의 `video_generate`와 `video_status`가 보이는지 확인하세요.

### 기존 llm-router에서 전환하기

Hub에는 기존 도구 17개가 같은 이름으로 포함돼 있습니다. 여기에 계정 조회, 이미지 생성·편집·조회, 영상 생성·조회, 영상 분석·조회, 사운드 생성·연장·조회가 추가됩니다. 기존 서버를 끄기 전에 진행 중인 작업과 tmux 대화를 마치고, 서버 이름까지 지정한 자동화는 새 MCP 이름으로 변경하세요. 두 서버의 요청 기록, 작업 키, tmux 세션은 별도로 보관됩니다. 기존 작업을 찾으려고 새 서버에 다시 제출하면 비용이 중복될 수 있습니다.

## 클라이언트에 설치하거나 업데이트하기

Account Hub 프로젝트 루트에서 실행합니다. `--target`은 클라이언트가 읽는 **스킬 상위 폴더**입니다. 아래 예시는 현재 사용자의 `.agents/skills`를 읽는 클라이언트용입니다. 별도 프로필이나 프로젝트에서만 쓰려면 해당 클라이언트가 검색하는 경로로 바꾸세요.

Windows PowerShell

```powershell
node scripts/install-skills.js --target "$HOME\.agents\skills"
```

Ubuntu

```sh
node scripts/install-skills.js --target "$HOME/.agents/skills"
```

Windows 클라이언트에서 Ubuntu의 MCP를 SSH 터널로 사용하면 Windows에 스킬을 설치합니다. Ubuntu에서 직접 실행하는 클라이언트에는 Ubuntu 쪽에 설치합니다. Hub로 실행할 때는 MCP 서버가 입력 영상과 참고 이미지에 접근할 수 있어야 합니다.

- 대상 폴더 안에 위 표의 스킬만 관리합니다. 같은 명령으로 이전 버전의 `hub-soundgen`을 업데이트하면 이어 만들기 지침을 설치하고 사용하지 않는 이전 지침을 정리합니다. 기본 `imagegen`과 공식 Sound 등 다른 스킬, MCP 연결 설정, 로그인 정보는 그대로 둡니다. `--target`을 생략하면 설치하지 않습니다.
- 서버를 업데이트한 후 같은 버전의 프로젝트에서 명령을 다시 실행하세요. 설치된 파일과 각 디렉터리의 `.account-hub.json`에 기록된 체크섬을 대조합니다. 변경이 없으면 파일을 다시 쓰지 않습니다.
- 같은 이름의 기존 디렉터리, 별도 편집, 추가 파일, 링크 등으로 안전한 교체를 확인할 수 없으면 설치를 중단합니다. 보존할 버전은 스킬 검색 경로 밖에 따로 보관한 뒤 다시 실행하세요.
- 클라이언트에서 스킬 목록을 새로 고치거나 새 세션을 여세요. 이름을 명시하려면 `$hub-videogen`처럼 클라이언트가 지원하는 호출 문법을 사용합니다. 스킬 이름을 생략했을 때 어떤 스킬을 불러오는지는 클라이언트에 따라 다릅니다.

## MCP에서 직접 읽기

관리형 Account Hub의 stdio와 HTTP 연결 모두 `resources/list`와 `resources/read`를 지원합니다. 예를 들어 영상 생성 지침은 `account-hub://skills/hub-videogen/SKILL.md`에서 읽습니다. 같은 방식으로 위 표의 스킬 이름을 넣어 각 `SKILL.md`를 가져올 수 있습니다. 이미지 스킬 본문의 상대 경로는 본문 URI 기준으로 해석합니다. 예를 들어 `references/prompting.md`는 `account-hub://skills/hub-imagegen/references/prompting.md`입니다.

리소스 목록에는 배포된 여섯 스킬과 Markdown 참고 자료가 있습니다. 예를 들어 `account-hub://skills/hub-x-search/SKILL.md`를 읽으면 검색 지침만 반환됩니다. 기존 독립 실행형 `llm-router-mcp`에는 이 리소스가 없습니다.

프로젝트 작업을 맡길 때는 로컬 모델과 CLI 모델 모두 `llm_headless_ask`에 `permissions: "workspace"`, 프로젝트의 절대 경로 `cwd`, 요청 내용을 전달합니다. 에이전트가 `workspace_list`로 파일을 찾고 `workspace_skill`로 필요한 스킬을 읽어 도구를 선택합니다. 실제 호출은 `toolCalls`에서 확인하세요. 미디어 작업은 설정된 서비스에 자료를 전송하고 사용량을 소모할 수 있습니다. 로컬 모델은 `llm_chat`에서도 같은 방식으로 작업하며 `hubMedia: false`로 외부 미디어 도구를 끌 수 있습니다. 일반 로컬 대화에는 도구가 없습니다. [로컬 모델과 작업 권한](../README.md#로컬-모델)

- 효과음·환경음·연주곡에는 `sound_generate`, 녹음 조회에는 `sound_status`, 계정 선택에는 `hub_accounts`를 사용합니다.
- 기존 녹음을 이어 만들 때는 `account-hub://skills/hub-soundgen/references/continuations.md`를 먼저 읽으세요. `sound_extend`는 이어 만들 작업을 예약합니다. 녹음을 만든 허브와 같은 컴퓨터에서 네이티브 Sound로 전송하는 절차도 지원해야 합니다.
