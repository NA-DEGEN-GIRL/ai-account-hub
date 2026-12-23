# Windows 데스크톱 앱

바탕화면 또는 시작 메뉴에서 **AI Account Hub**를 엽니다. **이 PC**는 이 컴퓨터의 계정과 호출 순서를, **SSH 연결**은 원격 서버의 계정과 호출 순서를 표시합니다. SSH 연결을 저장한 뒤에는 직접 지정한 이름이 버튼에 표시됩니다.

- 앱을 다시 실행하면 기존 창을 앞으로 가져옵니다. 허브가 꺼져 있으면 숨겨진 창에서 시작합니다. 처음에는 이 PC의 관리 화면을 엽니다.
- 상단 버튼으로 두 화면을 오가도 선택한 탭과 작성 중인 설정은 각 창에 유지됩니다. 앱을 닫기 전에 변경사항을 저장하세요.
- 앱을 닫으면 앱이 만든 SSH 터널이 닫힙니다. 로컬 허브와 원격 허브는 중지하지 않습니다. 별도 MCP 클라이언트가 원격 HTTP 연결을 계속 사용해야 한다면 앱의 터널 수명에 유의하세요.
- 연결이 끊어지면 **다시 연결**을 누릅니다. 연결 대상을 바꾸거나 삭제하려면 **연결 설정**을 엽니다. 연결 삭제는 서버 계정, SSH 키, 서버 데이터에 영향을 주지 않습니다.

## 최초 설치

64비트 Windows에서 .NET 10 SDK, WebView2 Runtime, PowerShell 7, Node.js 22.13 이상이 필요합니다. 일반 사용자 권한으로 프로젝트 루트에서 실행합니다.

```powershell
# 새 허브를 처음 설치할 때만 실행
.\scripts\windows.ps1 Install
# 이미 허브를 설치했다면 아래 명령만 실행
.\scripts\install-desktop.ps1
```

설치 스크립트는 사용자 전용 앱 폴더에 .NET 런타임을 포함한 실행 파일을 만들고 바탕화면과 시작 메뉴에 바로가기를 추가합니다. 로컬 허브는 원래 프로젝트의 Node.js 코드와 계정 저장소를 사용합니다. 프로젝트를 옮겼거나 앱을 업데이트할 때는 앱 창을 닫고 `install-desktop.ps1`을 다시 실행합니다. SSH 설정을 덮어쓰지 않습니다.

기존에 스크립트로 시작한 서비스는 등록된 프로세스와 포트가 일치하는 경우 재사용됩니다. 재부팅 뒤 같은 설치본의 실행 기록이 남아 있으면 이전 포트로 시작하며, 기록이 없으면 기본 포트 `4765`를 사용합니다. 터미널에서 직접 실행한 서버나 다른 앱이 포트를 점유하면 자동으로 종료하거나 연결하지 않습니다. 명령 프롬프트에서만 설정한 환경 변수는 바탕화면에서 실행한 앱에 전달되지 않을 수 있습니다.

허브 서버 코드도 함께 업데이트할 경우 진행 중인 작업을 마친 뒤 앱을 닫고 `.\scripts\windows.ps1 Stop`을 실행합니다. 설치를 마친 뒤 앱을 다시 열면 새 서버 코드가 적용됩니다. 기본 포트를 바꿔 쓰는 경우 명시적으로 중지한 뒤에는 앱을 열기 전에 `.\scripts\windows.ps1 Start -Port 5000`처럼 원하는 포트로 시작하세요.

## SSH 연결

1. Ubuntu에 [사용자 서비스](operations.md)를 설치합니다. 서비스 이름은 `ai-account-hub.service`입니다. 서버에는 `bash`, `systemctl --user`, `ss`, `awk`가 필요합니다. 마지막 SSH 세션이 닫힌 뒤에도 서비스를 유지하려면 Ubuntu에서 `loginctl show-user "$(id -u)" -p Linger --value`가 `yes`인지 확인합니다. 필요한 경우 `loginctl enable-linger "$(id -un)"`으로 활성화할 수 있습니다.
2. Windows OpenSSH에서 사용하는 `%USERPROFILE%\.ssh\config`에 서버를 등록합니다. 아래 값은 예시입니다. 실제 SSH 키는 OpenSSH 또는 SSH 에이전트가 관리합니다.

   ```sshconfig
   Host hub-host
       HostName server.example.org
       User your-user
   ```

3. 처음 연결하는 서버라면 터미널에서 호스트 키를 확인하고 `ssh -o BatchMode=yes hub-host true`가 비밀번호 입력 없이 성공하는지 확인합니다. 앱은 연결 전에 `ssh -G`로 포트 전달 규칙을 검사합니다. 추가 `LocalForward`, `RemoteForward`, `DynamicForward` 또는 `ClearAllForwardings yes` 설정이 적용되면 연결을 중단합니다. 이 경우 포트 전달 설정이 없는 별칭을 사용하세요.
4. 앱의 **연결 설정**에서 표시 이름, SSH 별칭(예시 `hub-host`), 원격 허브의 포트(기본 `4766`)를 입력한 뒤 **저장 후 연결**을 누릅니다. SSH 포트와 사용자 이름은 OpenSSH 설정을 따릅니다.

앱은 원격 서비스가 중지돼 있으면 시작하고, 해당 서비스의 프로세스가 `127.0.0.1` 포트를 소유하는지 확인합니다. 원격 허브와 같은 포트를 이 PC의 루프백에만 연결합니다. 기존 SSH 터널이 그 포트를 사용 중이면 해당 터널을 닫은 후 다시 연결하세요. 기존 프로세스나 SSH 호스트 키는 자동 교체하지 않습니다. 앱을 닫을 때까지 이 PC의 다른 로컬 프로그램도 해당 포트에 접근할 수 있으므로 신뢰하는 개인 장치에서 사용하세요.

## 계정 전송

Windows 앱과 Ubuntu 사용자 서비스를 모두 0.9.0 이상으로 업데이트하고 SSH 연결을 저장합니다. 앱 상단의 **계정 전송**에서 도착지 이름과 SSH 별칭을 먼저 확인하세요. 전송은 이 PC에서 해당 서버로만 진행합니다.

1. 같은 서비스에서 같은 계정으로 보이는 항목은 자동으로 제외합니다. 계정을 확인할 수 없으면 양쪽 허브에서 로그인 상태를 확인한 뒤 다시 불러옵니다.
2. 신규 계정을 선택합니다. 이름을 유지하면 표시 이름과 현재 호출 ID를 사용하며, 충돌할 경우 새 ID가 표시됩니다. 서버에는 별도의 전용 프로필을 만듭니다. 기존 프로필이나 기본 CLI 로그인은 덮어쓰지 않습니다.
3. **인증 정보 복사**를 선택하면 파일에 저장된 Codex ChatGPT 로그인과 Claude 구독 로그인을 한 번 전송합니다. 인증을 복사하지 않거나 서버 CLI에서 확인하지 못한 계정은 꺼진 채로 등록됩니다. 서버의 **로그인 · 관리**에서 로그인한 뒤 **사용 중**을 켜세요. 같은 공급자에 이미 등록된 계정을 다시 복사하지 않습니다.
4. 필요할 때만 호출 순서와 모델·추론 강도 설정을 선택하세요. 선택한 서비스의 서버 설정이 바뀔 수 있습니다. 확인되지 않은 계정이 포함된 순서, 유료 API 경로, 호환되지 않는 설정은 건너뜁니다. 설정을 선택하지 않아도 활성화된 새 계정은 기본 호출 순서에 참여할 수 있습니다.
5. 결과를 확인합니다. 전송이 중단되면 이미 반영된 항목은 유지됩니다. 목록을 다시 불러온 뒤 남은 항목만 전송하세요.

**두 기기에서 장기간 함께 쓸 때는 별도 로그인을 권장합니다.** 복사한 세션의 토큰을 한쪽에서 갱신하거나 폐기하면 다른 쪽에도 재로그인이 필요할 수 있습니다. [OpenAI의 인증 캐시 이전 안내](https://learn.chatgpt.com/docs/auth#fallback-authenticate-locally-and-copy-your-auth-cache)와 [동시 사용 주의사항](https://learn.chatgpt.com/docs/auth/ci-cd-auth)을 참고하세요. Claude의 파일 이전은 [현재 저장 방식](https://code.claude.com/docs/en/authentication#credential-management)에 의존하며 공급자가 기기 간 호환을 보장하지 않습니다. 복사 완료는 서버 CLI 상태와 계정 정보 확인을 뜻합니다. 모델 호출이나 사용량 검사는 실행하지 않습니다.

인증 파일은 확인된 SSH 연결의 표준 입력으로만 전송합니다. 브라우저, MCP, 요청 기록, Git에 전달하지 않습니다. 다른 제공자의 로그인 파일, 운영체제 키 저장소, API 키, 대화 내용, 작업 기록, 개인 SSH 설정은 복사하지 않습니다. API 키는 대상 허브에 직접 등록합니다. 이 기능은 지속적인 동기화를 하지 않습니다.

## 개인 설정과 배포

| 저장 위치 | 내용 |
| --- | --- |
| `%LOCALAPPDATA%\Programs\AI Account Hub` | 설치한 Windows 프로그램과 런타임 |
| `%LOCALAPPDATA%\AI Account Hub\installation.json` | 이 PC의 프로젝트 및 Node 실행 경로 |
| `%LOCALAPPDATA%\AI Account Hub\desktop.json` | 개인 표시 이름, SSH 별칭, 원격 허브 포트 |
| `%LOCALAPPDATA%\AI Account Hub\WebView2` | 로컬·SSH별 WebView2 데이터 디렉터리 |
| `%USERPROFILE%\.ssh` | OpenSSH가 관리하는 SSH 환경 |
| 각 호스트의 `~/.local/state/ai-account-hub` | 기본 허브 데이터. `AI_HUB_HOME`으로 변경 가능 |

배포용 소스에는 사용자별 설정, 인증 파일, 실제 계정 화면 캡처를 넣지 마세요. Git 이력이 있는 저장소를 공개할 때는 과거 커밋과 태그의 작성자 정보까지 별도로 확인합니다. 이력이 필요 없는 소스 패키지는 `git archive --format=zip --output=hub-source.zip "HEAD^{tree}"`로 만들 수 있습니다.

## 확인 방법

- `node test/desktop/startup.js`는 임시 저장소와 별도 포트에서 두 Windows 셸의 동시 실행, 잘못된 기록 복구와 포트 충돌 처리를 확인합니다.
- `dotnet run --file test/desktop/settings.cs`는 임시 폴더에서 개인 설정의 저장과 삭제, 프로세스 식별, 로그인 주소 제한을 검사합니다.
- `dotnet run --file test/desktop/ssh.cs`는 네트워크 연결 없이 임시 SSH 설정으로 별칭 입력, 포트 소유자, 추가 전달 규칙 처리를 확인합니다.
- `dotnet run --file test/desktop/ssh.cs -- hub-host 4766`는 지정한 호스트에 실제로 연결해 터널을 닫고 다시 여는 과정을 검사합니다. 먼저 앱이 사용하는 SSH 터널을 닫아 주세요.
- Windows PowerShell 7에서 `./test/desktop/window.ps1`을 실행하면 설치한 앱의 실행과 종료를 확인합니다. 저장한 원격 서버까지 검사하려면 `-WithSsh`를 추가합니다. 검사 중에는 앱 창을 조작하지 마세요.
