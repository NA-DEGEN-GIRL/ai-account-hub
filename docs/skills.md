# Account Hub 스킬 사용하기

[Account Hub MCP를 연결](media.md#mcp-연결)하면 같은 버전의 스킬 설명을 서버에서 읽을 수 있습니다. 클라이언트가 로컬 스킬 폴더를 검색해 요청에 맞는 스킬을 자동으로 선택한다면 아래 설치 명령을 한 번 실행하세요. 스킬을 설치해도 MCP 연결 설정과 로그인 정보는 바뀌지 않습니다.

| 스킬 | 요청 예시 |
| --- | --- |
| [hub-videogen](../skills/hub-videogen/SKILL.md) | “빗물이 찻잔에 떨어지는 6초 영상을 만들어 줘.” |
| [hub-imagegen](../skills/hub-imagegen/SKILL.md) | “이 캐릭터의 앞머리를 나노바나나로 분리해 줘.” |
| [hub-video-understanding](../skills/hub-video-understanding/SKILL.md) | “이 영상에서 소리가 끊기는 시간을 찾아 줘.” |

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

Windows 클라이언트에서 Ubuntu의 MCP를 SSH 터널로 사용하면 Windows에 스킬을 설치합니다. Ubuntu에서 직접 실행하는 클라이언트에는 Ubuntu 쪽에 설치합니다. 입력 영상과 참고 이미지 경로는 MCP 서버에서 접근할 수 있어야 합니다.

- 대상 폴더 안에 위 표의 세 디렉터리만 관리합니다. 기본 `imagegen` 등 다른 스킬은 그대로 둡니다. `--target`을 생략하면 설치하지 않습니다.
- 서버를 업데이트한 후 같은 버전의 프로젝트에서 명령을 다시 실행하세요. 설치된 파일과 각 디렉터리의 `.account-hub.json`에 기록된 체크섬을 대조합니다. 변경이 없으면 파일을 다시 쓰지 않습니다.
- 같은 이름의 기존 디렉터리, 별도 편집, 추가 파일, 링크 등으로 안전한 교체를 확인할 수 없으면 설치를 중단합니다. 보존할 버전은 스킬 검색 경로 밖에 따로 보관한 뒤 다시 실행하세요.
- 클라이언트에서 스킬 목록을 새로 고치거나 새 세션을 여세요. 이름을 명시하려면 `$hub-videogen`처럼 클라이언트가 지원하는 호출 문법을 사용합니다. 자동 선택 여부는 클라이언트에 따라 다릅니다.

## MCP에서 직접 읽기

관리형 Account Hub의 stdio와 HTTP 연결 모두 `resources/list`와 `resources/read`를 지원합니다. 예를 들어 영상 생성 지침은 `account-hub://skills/hub-videogen/SKILL.md`에서 읽습니다. 같은 방식으로 `hub-imagegen` 및 `hub-video-understanding`의 `SKILL.md`를 가져올 수 있습니다. 이미지 스킬 본문의 상대 경로는 본문 URI 기준으로 해석합니다. 예를 들어 `references/prompting.md`는 `account-hub://skills/hub-imagegen/references/prompting.md`입니다.

리소스 목록은 배포된 세 스킬과 Markdown 참고 자료만 포함합니다. 리소스를 읽으면 지침이 반환되며 생성이나 분석은 실행되지 않습니다. 기존 독립 실행형 `llm-router-mcp`에는 이 리소스가 없습니다.
