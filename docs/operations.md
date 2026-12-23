# 설치와 운영

Windows와 Ubuntu Server는 각자의 계정 목록, 폴백 순서, 키, 파일을 사용합니다. 같은 컴퓨터에서 실행한 stdio, HTTP, CLI는 같은 관리 폴더를 지정하면 상태를 공유합니다. 두 컴퓨터가 SQLite 파일을 동시 사용하는 구성은 지원하지 않습니다.

## 준비

- Node.js 22.13 이상과 npm이 필요합니다. Node 22에서는 내장 SQLite의 실험 기능 안내가 표준 오류로 출력될 수 있습니다. MCP의 표준 출력은 프로토콜용입니다.
- 필요한 공급자 CLI를 같은 OS 사용자로 설치합니다. 명령 이름은 `codex`, `claude`, `agy`, `grok`, `muse`입니다. tmux 세션 기능은 `tmux`가 필요합니다. Windows에서는 tmux-windows로 시험했습니다. API 이미지 생성에는 Codex CLI가 필요 없습니다.
- 한 관리 폴더에는 한 OS 사용자의 계정만 둡니다. 공유 드라이브, 동기화 폴더, 홈 디렉터리 전체를 관리 폴더로 사용하지 마세요.

## 관리 화면과 MCP 접근

v0.5.1부터 Windows와 Ubuntu 모두 관리 화면을 열면 별도의 로그인이나 잠금 해제 없이 바로 사용할 수 있습니다. 서버는 `127.0.0.1`에서만 연결을 받고 호스트와 포트를 확인합니다. 브라우저에서 관리 API를 호출할 때는 관리 화면과 출처가 같은지 검사합니다.

혼자 사용하는 신뢰할 수 있는 컴퓨터와 서버에서만 실행하세요. 로컬 포트에 접근할 수 있는 다른 사용자나 프로그램도 이메일과 표시 이름을 보고, 공급자 로그아웃을 실행하고, 호출 순서를 바꿀 수 있습니다. SSH 터널을 열면 터널을 연 컴퓨터에서도 같은 주의가 필요합니다. LAN이나 인터넷에 포트를 공개하거나 외부 프록시로 연결하지 마세요.

- 기존 스크립트는 관리 API에 `node bin/ai-account-hub.js token admin`으로 얻은 Bearer 키를 계속 사용할 수 있습니다.
- HTTP MCP의 `/mcp`에는 `node bin/ai-account-hub.js token mcp`로 얻은 별도 Bearer 키가 필요합니다. 이 키로 유료 도구를 실행할 수 있으므로 대화, 저장소, URL 또는 명령줄 인수에 넣지 마세요.
- 같은 컴퓨터의 stdio MCP는 기존처럼 별도 키 없이 실행합니다.

브라우저 동작을 자동 검사하려면 개발 의존성을 설치한 프로젝트에서 `AI_HUB_TEST_CHROME` 환경 변수를 Chrome 실행 파일의 전체 경로로 지정하고 `node --test test/dashboard.test.js`를 실행합니다. 이 검사는 임시 폴더에서 별도의 허브를 실행하고 새 계정과 호출 순서를 저장한 뒤 새로고침합니다. 운영 계정이나 유료 도구를 사용하지 않습니다.

## Windows

프로젝트 루트의 PowerShell 7(`pwsh`)에서 실행합니다. 스크립트 실행이 제한된 환경에서는 아래의 Node.js 명령을 직접 사용해도 됩니다. 새 설치에만 `Install`이 필요합니다. 이 명령은 잠금 파일의 의존성을 설치하고 기본 CLI 로그인 경로 5개를 등록합니다.

```powershell
Set-Location D:\projects\ai-account-hub
.\scripts\windows.ps1 Install
.\scripts\windows.ps1 Start
.\scripts\windows.ps1 Status
```

[계정 관리 화면](http://127.0.0.1:4765/)을 엽니다. 같은 Windows PC에서 쓰는 MCP 클라이언트에는 stdio가 간단합니다. HTTP MCP 클라이언트용 키는 `.\scripts\windows.ps1 McpToken`으로 확인합니다. 키를 클립보드로 옮긴 경우 붙여 넣은 뒤 지워 주세요.

Node.js로 직접 실행할 때는 프로젝트 디렉터리에서 `node bin/ai-account-hub.js serve`를 사용합니다. 새 설치라면 먼저 README의 설치와 초기화를 마치세요. 직접 실행한 창은 열어 두고, 종료할 때는 그 창에서 Ctrl+C를 누릅니다. 실행 중인 관리 서버와 같은 포트를 중복 사용하지 마세요.

- `.\scripts\windows.ps1 Probe`는 각 CLI의 인증 상태를 검사합니다.
- `node scripts/check-service.js --probe`는 계정 상태, 관리 화면의 API 접근, HTTP MCP 인증, 도구 23개 및 실제 MCP 조회를 확인합니다. 유료 생성을 실행하지 않습니다.
- `.\scripts\windows.ps1 Stop`은 해당 설치 경로, 프로세스 ID와 생성 시각이 일치하는 인스턴스에 종료를 요청합니다. 실행 중인 미디어 작업이 있으면 완료 후 다시 실행합니다.
- 기본 포트를 바꾸려면 `Start -Port 4770`처럼 지정합니다. 데이터 폴더 변경은 `-DataDir D:\AIHubData` 또는 `AI_HUB_HOME`으로 합니다. CLI와 MCP 양쪽에 같은 경로를 지정합니다.
- 강제 종료나 로그인 시 자동 시작 등록을 수행하지 않습니다. Windows를 다시 시작한 뒤에는 `Start`로 실행합니다.

## Ubuntu Server

서버의 프로젝트 루트에서 일반 사용자로 실행합니다. 설치 스크립트는 `systemd --user`, `systemd-analyze`, `ss`, `curl`과 `sha256sum`을 사용합니다. `--start`는 검증한 사용자 서비스를 설치하고 시작합니다. 이미 실행 중이면 재시작하므로 작업 상태를 먼저 확인하세요.

```bash
npm ci --omit=dev --ignore-scripts
node bin/ai-account-hub.js init --adopt
bash scripts/install-ubuntu.sh --start
systemctl --user is-active ai-account-hub.service
node scripts/check-service.js --probe
```

기본 서비스 포트는 4766입니다. 변경할 때는 `AI_HUB_PORT=4770 bash scripts/install-ubuntu.sh --start`처럼 지정합니다. 직접 실행하는 `node bin/ai-account-hub.js serve`의 기본 포트는 두 OS 모두 4765입니다. 스크립트의 서비스는 4766을 명시적으로 사용합니다.

Windows에서 SSH 터널을 열어 두면 [Ubuntu 관리 화면](http://127.0.0.1:4766/)과 `http://127.0.0.1:4766/mcp`로 연결할 수 있습니다. 호스트 헤더 검사를 위해 터널 양쪽 포트가 같아야 합니다. SSH 창을 닫으면 해당 터널만 닫힙니다.

```powershell
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4766:127.0.0.1:4766 ubuntu-server
```

```bash
systemctl --user status ai-account-hub.service --no-pager
journalctl --user -u ai-account-hub.service --since today
systemctl --user stop ai-account-hub.service
systemctl --user start ai-account-hub.service
```

서비스 파일은 `~/.config/systemd/user/ai-account-hub.service`에 있습니다. 설치 과정은 자동 시작이나 lingering 설정을 바꾸지 않습니다. 부팅 후 자동 실행을 원할 때만 `systemctl --user enable ai-account-hub.service`를 사용합니다. SSH 로그아웃 후에도 서비스가 필요하면 `loginctl show-user "$(id -u)" -p Linger`로 확인합니다. `Linger=no`인 시스템은 관리자가 사용자 서비스의 로그아웃 후 실행을 허용해야 할 수 있습니다.

업데이트할 때는 새 릴리스 폴더에 파일을 풀어 테스트한 뒤 그 폴더에서 설치 스크립트를 실행합니다. 서비스의 실제 경로는 `systemctl --user show ai-account-hub.service -p WorkingDirectory`로 확인합니다. 기존 관리 폴더를 유지하면 다시 로그인할 필요가 없습니다. 이전 코드로 복귀할 때는 같은 관리 데이터 형식을 지원하는 이전 폴더에서 설치 명령을 실행합니다.

## 계정과 과금

### 표시 이름과 호출 ID

**계정**과 **호출 순서** 탭에서 표시 이름, 이메일, 호출 ID와 연결 방식을 함께 확인할 수 있습니다. 이메일은 공급자 CLI나 해당 프로필의 로그인 정보에서 조회합니다. 이메일이 표시돼도 로그인 만료 여부는 별도로 확인해야 합니다.

계정 행에서 **계정 관리** 또는 **로그인 · 관리**를 누르고 원하는 항목을 수정한 뒤 **이름 저장**을 누릅니다.

- **표시 이름**은 이 컴퓨터의 관리 화면에서만 사용합니다. 최대 50자로 적을 수 있고 빈칸으로 저장하면 지워집니다. 재로그인해도 유지됩니다. 자동 조회한 이메일과 표시 이름은 MCP의 `hub_accounts`나 CLI의 `accounts` 목록에 포함되지 않습니다.
- **호출 ID**는 MCP의 `account` 인자와 CLI 명령에서 사용합니다. 영문 소문자로 시작하고 영문 소문자, 숫자, `-`, `_`를 최대 48자까지 쓸 수 있습니다. Windows 예약어는 사용할 수 없습니다. 새 계정에는 사용 가능한 ID가 제안됩니다. 변경하면 목록과 호출 결과에는 새 ID가 표시됩니다. 이전 ID는 이 계정에서 계속 사용할 수 있으며 다른 계정에 재할당할 수 없습니다.

두 항목을 변경해도 로그인 프로필, 세션, 작업 기록과 기능별 순서는 유지됩니다. 프로필 폴더 이름은 최초 등록 ID로 남습니다. 이름이나 ID에 키나 비밀번호를 적지 말고 화면을 공유할 때 이메일과 인증 링크, 기기 코드를 가리세요.

| 연결 방식 | 로그인과 로그아웃의 적용 범위 |
| --- | --- |
| 기본 CLI | `init --adopt`가 등록한 `codex-local` 등입니다. 허브를 실행하는 OS 사용자의 기본 CLI와 로그인을 공유합니다. 이 로그인을 쓰는 다른 프로그램도 영향을 받습니다. |
| 전용 프로필 | 두 번째 계정은 **계정 추가 → 새 로그인 전용 프로필**로 등록합니다. 해당 프로필의 CLI 로그인만 바뀝니다. 같은 OS 사용자의 다른 프로그램에 대한 보안 격리 기능은 없습니다. |
| API 키 | 이메일 대신 환경 변수 이름을 표시합니다. 표시 이름을 지정할 수 있습니다. 키 교체는 아래의 서비스 환경 변수 설정을 따릅니다. |

### 로그인 관리

계정 행의 **로그인 · 관리** 또는 **계정 관리**에서 대상을 확인하고 원하는 동작을 선택합니다. **로그인**은 공급자의 인증 절차를 시작합니다. **로그아웃**은 공급자 CLI의 로그인 정보를 지우며 CLI가 저장한 API 키도 삭제될 수 있습니다. 계정 등록과 호출 순서는 유지됩니다. **재로그인**은 먼저 로그아웃한 뒤 다시 로그인하므로 인증을 취소하거나 실패해도 이전 로그인은 복원되지 않습니다. 허브 호출만 중단하려면 목록의 **사용 중**을 끄세요.

| 공급자 | Windows | Ubuntu Server |
| --- | --- | --- |
| Codex, Grok, Muse Code | **인증 페이지 열기**를 누르고 코드가 표시되면 입력합니다. | SSH 터널로 연 관리 화면에서 같은 절차를 진행합니다. |
| Claude, Antigravity | 허브가 실행 중인 PC에 열린 별도 로그인 창에서 인증합니다. | **명령 복사**를 누르고 별도 터미널에서 `ssh ubuntu-server`로 접속합니다. 허브와 같은 사용자로 복사한 명령을 실행한 뒤 관리 화면에서 **로그인 완료 확인**을 누릅니다. |

Ubuntu의 Claude와 Antigravity는 복사한 명령을 실행해야 로그인이나 재로그인이 시작됩니다. 로그아웃은 두 OS 모두 관리 화면에서 바로 처리합니다. 허브가 직접 시작한 인증은 최대 15분간 기다립니다. 관리 창을 닫아도 진행되며, 다시 열어 **인증 취소**를 누를 수 있습니다. 직접 실행한 터미널 명령은 해당 터미널에서 중단하세요. 계정을 사용하는 허브 작업이 있으면 완료 후 다시 시도하고, 해당 계정에 연결된 tmux 세션이 살아 있으면 화면에 표시된 세션 이름을 확인하고 필요할 때만 종료하세요. 종료가 확인된 세션의 연결 기록은 자동 정리하고, 상태를 확인할 수 없으면 인증 변경을 중단합니다.

터미널에서는 프로젝트 루트에서 `node bin/ai-account-hub.js` 뒤에 `login ID`, `relogin ID`, `logout ID` 중 하나를 붙여 실행합니다. 로그인과 재로그인에 `--device`를 추가하면 Codex와 Grok은 기기 인증을, Antigravity는 브라우저를 자동으로 열지 않는 방식을 사용합니다. Claude와 Muse Code는 각 CLI의 기본 인증 절차를 따릅니다.

### 기능별 호출 순서 편집

**호출 순서**에서 서비스와 기능을 선택합니다. **기본 순서**에는 자동 선택 대상인 계정이 우선순위 순으로 보입니다. 예를 들어 Codex의 대화와 영상 분석은 각각 다른 순서를 저장할 수 있습니다.

1. 왼쪽 손잡이를 원하는 위치까지 끌거나 **↑** **↓**로 한 칸씩 이동합니다. 드래그 중 Esc를 누르면 이동을 취소합니다.
2. **제외**로 목록에서 빼거나 아래의 **제외된 계정**에서 **추가**로 맨 뒤에 넣습니다. 꺼진 계정은 순서에 넣어도 활성화하기 전까지 건너뜁니다.
3. **변경한 순서 저장**을 누릅니다. 서비스와 기능마다 따로 저장하세요. **직접 지정**을 사용하면 나중에 추가한 계정은 자동으로 포함되지 않습니다.

마지막 계정까지 빼고 **모두 제외하고 저장**을 누르면 그 기능에서 자동으로 계정을 선택하지 않습니다. 다른 기능과 로그인, 이미 계정에 연결된 세션, `account`로 직접 지정한 호출은 그대로 유지됩니다. **기본 순서로 복원**을 누르고 저장하면 직접 지정한 순서와 제외 설정이 지워집니다. CLI에서 계정 목록 없이 `route`를 실행해도 기본 순서로 돌아갑니다.

### Codex 계정 추가와 폴백

```bash
node bin/ai-account-hub.js add codex codex-02 --priority 10
node bin/ai-account-hub.js login codex-02 --device
node bin/ai-account-hub.js enable-video codex-02
node bin/ai-account-hub.js probe codex-02
node bin/ai-account-hub.js limits codex-02
node bin/ai-account-hub.js route codex analysis codex-02 codex-local
```

`enable-video`는 해당 프로필에 Video Understanding 플러그인이 없는 경우에만 필요합니다. `codex-local`은 `init --adopt`로 등록한 기본 계정입니다. 원하는 순서를 저장하면 첫 계정이 로그아웃 상태이거나, 한도가 확인되어 소진됐거나, 다른 미디어 작업을 처리 중일 때 다음 계정을 확인합니다. 특정 계정만 쓰려면 도구 입력의 `account`를 지정합니다. 기능별 순서를 지울 때는 계정 목록 없이 `route codex analysis`를 실행합니다.

Codex 로그인 후보가 여러 개면 공식 app-server의 사용 한도를 조회하고 5분간 재사용합니다. 자동 한도 조회는 7초까지 기다립니다. 조회에 실패하면 로그인 확인을 기준으로 선택하고 이후 1분간 해당 계정의 자동 한도 조회를 쉽니다. 수동 조회는 이 기간에도 가능합니다. 다른 공급자는 사용 한도를 추정하지 않습니다. Grok은 `grok whoami --format json`에서 현재 활성 로그인 상태를 확인합니다. 해당 명령을 지원하지 않거나 응답이 불명확한 경우 상태 확인 실패로 처리합니다. Muse는 로컬 인증 파일 형식만 검사하므로 원격 로그인이 만료되었을 수 있습니다. 파일에 API 키만 확인되면 별도 키 계정을 등록하도록 안내합니다. 계정 전환은 제출 전의 장애, Images API의 명시적인 401·429 응답, 과금 한도 도달을 알리는 400 응답(`billing_hard_limit_reached`) 또는 모델 접근 권한이 없다는 403·404 응답처럼 접수되지 않았음을 알 수 있는 경우로 제한합니다. DNS 오류나 연결 거부는 폴백 대상입니다. 전송 이후의 타임아웃, 불명확한 CLI 실패, 정책 거절 시 새로 제출하지 않습니다.

### Images API와 Codex 로그인 순서

```bash
node bin/ai-account-hub.js add codex api-01 --key-ref HUB_KEY_OPENAI
node bin/ai-account-hub.js route codex image api-01 codex-02 codex-local
```

허브에는 변수 이름만 등록합니다. 실제 키는 운영자가 해당 서버 프로세스에 주입합니다. Windows에서는 보안 저장소에서 변수를 읽어 오는 PowerShell 세션에서 서버를 시작합니다. Ubuntu 사용자 서비스는 선택적으로 `~/.local/state/ai-account-hub/service.env`를 읽습니다. 이 파일을 만드는 경우 사용자 전용 권한 `0600`으로 두고 `HUB_KEY_OPENAI`와 같은 이름의 값만 입력합니다. 서비스 환경을 바꾼 뒤 작업이 없을 때 재시작합니다. stdio를 쓰는 클라이언트에는 해당 변수도 별도로 전달해야 합니다. 다른 앱이 보관한 키는 자동으로 가져오지 않습니다.

명시적인 순서가 없으면 같은 과금 방식 안에서만 폴백합니다. 로그인 계정이 있으면 우선순위가 같을 때 로그인을 선택합니다. 활성 API 키 계정이 모든 로그인 계정보다 우선순위 숫자가 작거나 해당 기능에 맞는 로그인 계정이 없으면 API 키를 사용합니다. 관리 화면의 호출 순서와 CLI `add` 결과에서 기능별 기본 과금 방식을 확인할 수 있습니다. 최우선 로그인 계정을 껐다는 이유로 유료 API가 자동 활성화되지 않습니다. 반대로 최우선 API 계정을 끄고 다음 우선순위에 로그인 계정이 남아 있다면 그 계정을 쓸 수 있습니다. 로그인과 API를 함께 쓰려면 위와 같이 명시적으로 저장합니다. API 모델을 고정하거나 JPEG·WebP를 지정한 요청은 로그인 계정에서 수행할 수 없습니다.

## 파일과 기록

- 기본 폴더는 `~/.local/state/ai-account-hub`입니다. `exchange`에는 모델로 보낼 파일만 놓습니다. 계정이나 비밀 키 파일을 두지 마세요. 안에 넣은 원본은 자동 삭제되지 않습니다.
- HTTP 클라이언트가 사용할 다른 작업 폴더는 서버 프로세스의 `AI_HUB_WORKSPACES`에 등록합니다. Windows에서는 세미콜론으로, Ubuntu에서는 콜론으로 구분합니다. stdio는 실행 디렉터리도 허용합니다.
- MCP는 호스트에서 공급자 CLI를 실행합니다. 신뢰한 클라이언트에만 연결하세요. 공급자에게 전달한 이미지, 영상, 질문은 해당 서비스에서 처리합니다. 로컬 파일 제한은 도구 인수를 검증하며 공급자 CLI 자체의 운영체제 권한을 제한하지 않습니다.
- `hub.sqlite`에는 계정 참조, 순서, 상태, 이미지 작업 요약과 영상 분석 답변 등이 저장됩니다. 활동 기록은 새 기록을 추가할 때 90일 이전 항목을 정리합니다. 이미지 원본은 `state/images`, 영상은 `state/media`, 실제 제출 기록은 `state/video-jobs`에서 확인할 수 있습니다. Codex 생성 원본과 Muse 세션 기록이 공급자 프로필에도 남을 수 있습니다.
- 장기 실행 stdio와 HTTP MCP 서버는 라우터 관련 입력·응답 및 영상 파일을 기본 14일 후 정리합니다. `LLM_ROUTER_MCP_RETENTION_DAYS=0`으로 자동 정리를 끌 수 있습니다. 유료 영상 중복 방지 키는 유지합니다. 이미지 및 SQLite의 분석 답변은 이 정리 대상에 포함되지 않습니다. 중요한 산출물은 별도 보관하세요.
- 작업 도중 연결이 끊어졌다면 [미디어 복구 방법](media.md)을 따릅니다. 강제 종료한 직후에는 임시 잠금이 풀릴 때까지 최대 약 2분이 걸릴 수 있습니다.
