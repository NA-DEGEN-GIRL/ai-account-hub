# 사운드, 영상과 이미지 도구

이 문서는 **Hub MCP에서 실행하는 작업**의 입력과 복구 방법을 설명합니다. [Hub 스킬 사용 설명서](skills.md)에서 현재 대화의 자체 도구를 우선하는 조건과 허브를 직접 지정하는 방법을 확인하세요. 네이티브 작업에는 해당 도구의 입력 형식과 작업 기록을 사용합니다.

관리 서버는 기존 라우터 도구 17개와 대화·계정·미디어 도구 13개를 합쳐 총 30개를 제공합니다. MCP의 `tools/list`가 실제 설치본의 입력 스키마입니다. 파일 경로는 서버가 실행 중인 컴퓨터 기준입니다. 프롬프트와 입력 자료가 해당 공급자에게 전송되므로 외부 전송을 허용한 자료만 사용하세요.

## MCP 연결

stdio를 지원하는 클라이언트에서는 아래처럼 설정합니다. 예시의 `C:/src/ai-account-hub`를 실제 설치 경로로 바꾸고 클라이언트의 설정 형식에 맞추세요. Ubuntu에서는 `args`의 첫 경로를 서버의 절대 경로로 바꾸세요. `~`가 자동 확장된다고 가정하지 마세요.

```json
{
  "mcpServers": {
    "account-hub": {
      "command": "node",
      "args": ["C:/src/ai-account-hub/bin/ai-account-hub.js", "mcp"]
    }
  }
}
```

Streamable HTTP를 쓰려면 Windows에는 `http://127.0.0.1:4765/mcp`, Ubuntu 사용자 서비스에는 `http://127.0.0.1:4766/mcp`를 설정합니다. 클라이언트의 비밀 저장소에서 `Authorization: Bearer <MCP_KEY>` 헤더를 주입합니다. 이 값은 `node bin/ai-account-hub.js token mcp`로 해당 호스트에서만 확인하세요. 초기화 응답의 `Mcp-Session-Id`를 이후 POST에 사용합니다. 서버 재시작 등으로 기존 세션에 404가 오면 다시 초기화한 뒤 원래 작업 키로 상태부터 조회하세요. 동영상이나 이미지 작업은 수 분이 걸릴 수 있습니다. 도구 호출 제한 시간을 생성 제한보다 길게 설정합니다. 키가 다른 두 서버를 연결할 때는 서버 이름을 달리 지정하세요.

tmux는 세션 준비와 답변 대기 시간을 따로 계산합니다. 답변은 기본 10분을 기다리고, 작업 중이면 기본 최대 25분까지 연장합니다. 관리형 MCP는 진행 알림을 요청한 클라이언트에 계정 선택과 세션 준비 중에도 진행 상황을 보냅니다. 클라이언트의 별도 호출 제한이 짧으면 그 전에 연결이 끝날 수 있습니다. 기본 설정이라면 호출 제한을 30분으로 두고, 더 긴 작업은 준비 시간을 포함해 늘리세요. 종료 후에도 답변이 진행 중일 수 있으므로 같은 계정·세션에서 기존 `nonce`로 `llm_tmux_wait`를 사용하세요.

MCP가 아직 연결되지 않은 경우 프로젝트 루트에서 `node bin/ai-account-hub.js call TOOL`로 같은 입력 스키마를 시험합니다. Linux는 `node bin/ai-account-hub.js call hub_accounts < args.json`, PowerShell 7은 `Get-Content -Raw -Encoding utf8 args.json | node bin/ai-account-hub.js call hub_accounts`처럼 사용합니다. `hub_accounts`의 입력은 `{}`입니다. CLI 단건 호출은 응답의 JSON 부분만 출력합니다.

## 사운드 생성

[hub-soundgen](../skills/hub-soundgen/SKILL.md)이 Hub에서 실행될 때는 **ChatGPT로 로그인한 Codex CLI와 공식 Sound 플러그인**이 필요합니다. 선택한 프로필에서 Sound를 활성화하세요. Hub는 Codex 앱 서버를 통해 OpenAI Sound를 호출합니다. API 키, 별도의 대화 모델과 추론 강도 설정은 사용하지 않습니다. 로컬 모델이 요청을 작성해도 프롬프트는 OpenAI로 전송됩니다.

**호출 순서 → Codex → 사운드 생성**에서 계정 순서를 정하거나 `route codex sound`를 사용합니다. 특정 로그인만 쓰려면 `hub_accounts`에서 확인한 호출 ID를 `account`에 지정합니다. 생성에는 해당 로그인 계정의 사용량이 필요할 수 있습니다.

### 효과음·환경음·연주곡 요청

같은 내용으로 여러 테이크를 동시에 요청하면 작업 키가 달라도 진행 중인 한 작업으로 합쳐질 수 있습니다. 서로 다른 `seed`와 작업 키를 사용하거나 먼저 요청한 작업이 완료된 뒤에 다음 테이크를 요청하세요. 결과의 `nonce`가 서로 다른지 확인합니다.

한 녹음마다 `sound_generate`를 한 번 호출합니다. `kind`, `prompt`, `seconds`, `idempotencyKey`는 필수입니다. 길이는 0.1초 단위로 0.1초에서 180초까지 지정합니다. 예시 키는 새 작업마다 고유한 값으로 바꾸고, 조회를 위해 서버 이름과 함께 보관하세요.

| `kind` | 용도 | 프롬프트에 담을 내용 |
| --- | --- | --- |
| `sfx` | 게임 효과음 | 소리의 재질, 청취 거리, 발생 순간과 잔향 |
| `ambience` | 환경음 | 듣는 위치, 지속되는 배경 소리, 간헐적으로 들리는 가까운 소리 |
| `music` | 오리지널 연주곡 | 게임 장면, 분위기, 빠르기, 악기와 전개 |

예를 들어 돌문이 열리는 소리에 시간 순서를 지정할 수 있습니다.

```json
{
  "kind": "sfx",
  "prompt": "석실 안에서 듣는 무거운 돌문 소리. 대화와 음악 없이 짧은 동굴 잔향을 남겨 줘.",
  "seconds": 4.5,
  "sections": [
    { "start": 0, "end": 0.7, "description": "녹슨 걸쇠가 철컥 풀린다." },
    { "start": 0.7, "end": 4.5, "description": "돌문이 바닥을 긁으며 밀려나 둔탁하게 멈춘다." }
  ],
  "idempotencyKey": "ruins-gate-take-01"
}
```

배경음악은 원하는 악기와 장르도 지정할 수 있습니다.

```json
{
  "kind": "music",
  "prompt": "고요한 유적을 탐험하는 게임의 느리고 불안한 연주곡. 발소리가 잘 들리게 중간 음역에 여백을 두고, 끝에서 첫 장면의 긴장감으로 돌아와 줘.",
  "seconds": 40,
  "instruments": ["cello", "bass clarinet"],
  "genres": ["dark fantasy", "ambient"],
  "idempotencyKey": "ruins-exploration-take-01"
}
```

- `genres`, `instruments`, `keywords`는 각각 문자열을 최대 5개까지 받습니다. `seed`는 0~4294967295 정수입니다. 같은 시드로 결과가 완전히 같아지지는 않을 수 있습니다.
- `sections`의 각 구간에는 `description`이 필요하고 `label`도 붙일 수 있습니다. `0 ≤ start < end ≤ seconds`를 만족하도록 겹치지 않게 시간순으로 지정합니다. 전체에 적용할 때는 한 항목에만 `throughout: true`와 설명을 넣고 시작·종료 시각은 생략하세요.
- 지정한 시점과 반복 재생 지점은 생성 지시입니다. 중요한 효과음의 시작점이나 반복 구간의 이음새는 실제 파일로 확인하세요.

놀이공원의 웅성거림이나 관중의 환호처럼 말이 구분되지 않는 소리는 환경음으로 만들 수 있습니다. Hub는 대사·내레이션·가창 생성과 해당 녹음의 연장을 지원하지 않습니다.

### 기존 녹음 이어 만들기

효과음·환경음·연주곡의 마지막 부분을 바탕으로 다음 구간을 만듭니다.

**허브가 실행되는 컴퓨터에서 네이티브 Sound 도구를 사용할 수 있어야 합니다.** 기존 녹음과 같은 계정·작업공간에서 원본 파일을 확인하고, 서명된 이어 만들기 파일을 공식 Sound에 전달해야 합니다. Windows 클라이언트에 Ubuntu의 HTTP MCP만 연결한 상태라면 이 조건을 충족하지 않습니다. 클라이언트가 실제로 지원하는지 먼저 확인하세요.

1. 원래 허브에서 `sound_status`로 원본의 완료 여부와 `nonce`를 확인합니다. 원본 WAV나 MP3만으로는 이어 만들 수 없습니다.
2. `sound_extend`에 원본의 `sourceNonce`, 기존 소리와 다음 구간을 함께 설명하는 `prompt`, 추가할 길이 `seconds`, 새 `idempotencyKey`를 보냅니다. 예시의 원본 식별자와 작업 키를 교체하세요.

```json
{
  "sourceNonce": "<기존 녹음의 nonce>",
  "prompt": "멀리서 강물이 흐르는 숲속 환경음을 이어 간다. 물소리는 그대로 유지하고 나뭇잎을 흔들던 바람이 점차 잦아든다.",
  "seconds": 8,
  "idempotencyKey": "forest-wind-ending-01"
}
```

3. `requires_native_sound`는 아직 전송하지 않은 예약입니다. **새 예약의 `nonce`**로 [로컬 전송 절차](../skills/hub-soundgen/references/continuations.md)를 한 번 실행합니다. 클라이언트는 원본 계정의 접근 권한을 확인하고 공식 Sound에 요청한 뒤 응답을 같은 허브에 전달합니다. 터미널에 비공개 작업 정보나 다운로드 주소를 출력하지 마세요.
4. 전송 후에는 `sound_status`로 새 작업을 조회합니다. 도중에 연결이 끊기면 제출을 반복하지 마세요. `joined: true`이면 이미 연결한 파일입니다. `seconds`는 전체 재생 시간, `clipSeconds`는 새 구간의 길이입니다. 직접 다시 이어 붙이지 마세요. 연결 여부가 확인되지 않았다면 결과를 따로 보관하고 이음새를 직접 확인합니다.

참조하는 마지막 원본 구간과 새로 만들 분량의 합은 180초까지입니다. 이전에 재생용으로 연결해 둔 전체 길이와는 다를 수 있습니다. 예를 들어 60초 원본에는 최대 120초를 더할 수 있습니다. 모델에는 끝부분 최대 30초가 들리므로 유지할 지시를 반복합니다. `sections`의 시간은 추가 분량의 시작을 0초로 삼습니다.

### 사운드 조회와 파일 받기

네이티브 Sound로 시작한 녹음은 원래 워크스페이스에서 작업 ID와 `get_audio_result`로 조회합니다. Hub의 장기 실행 MCP는 요청 후 30초가 지나고 작업 등록이 확인되면 완료 전에 `running`을 반환할 수 있습니다. 단건 `ai-account-hub call`은 공급자 응답을 기록한 뒤 종료합니다. 공급자가 `pending`을 반환하면 나중에 조회해야 합니다.

Hub 작업 중 연결이 끊겼거나 진행 상황을 확인하려면 같은 허브의 `sound_status`에 원래 키 하나를 보냅니다. 응답에서 받은 `nonce`만 사용해도 됩니다.

```json
{"idempotencyKey":"ruins-exploration-take-01"}
```

- `running` 또는 `pending`이면 `pollAfterSeconds`에 표시된 시간(초)만큼 기다린 뒤 같은 작업을 조회하세요. 이미 `pending`으로 확인된 작업은 조회 중 통신이 끊겨도 같은 작업을 다시 조회할 수 있습니다.
- 녹음이 `completed`이면 `wavPath`에서 WAV를 받습니다. `mp3Path`가 있으면 MP3도 받을 수 있습니다. 실제 길이 `seconds`와 `warnings`를 확인하세요. WAV가 있어도 지원되는 서명 파일이 없으면 연장할 수 없습니다. Ubuntu 서버에 저장한 경로는 Windows에서 바로 열리지 않습니다. 필요한 오디오 파일만 SSH로 복사하세요.
- `unconfirmed`의 경우 Hub가 최초 요청과 같은 세션에서 원래 작업의 재개를 최대 한 번 처리합니다. 여전히 미확정이거나 `unknown`이면 새로 생성하지 마세요. 원래 계정의 기록을 확인하세요. `unavailable`, `failed`, `rejected`이면 작업을 멈추고 사유를 확인합니다.
- 파일이 누락되면 원래 작업을 조회합니다. 새 키로 생성하면 사용량이 중복 차감될 수 있습니다. 공급자 작업 ID, 서명된 다운로드 주소와 이어 만들기용 파일은 공유하지 마세요.

MP3를 받으려면 Hub 서버에서 `ffmpeg`와 `libmp3lame` 인코더를 사용할 수 있어야 합니다. MP3 변환 또는 검증에 실패해도 원본 WAV는 유지됩니다. `peakDbfs`, `rmsDbfs`, `quietTailSeconds`는 음량과 끝부분의 무음을 점검하는 참고값입니다. 원하는 악기와 소리가 정확히 나오는지는 직접 들어 보세요.

## 영상 생성

[hub-videogen](../skills/hub-videogen/SKILL.md)이 Hub를 선택하면 한 편마다 `video_generate`를 한 번 호출합니다. `idempotencyKey`는 필수입니다. `provider`를 생략하면 Muse의 영상 계정 순서를 먼저 사용합니다. 사용 가능한 계정이 없거나 작업 기록상 제출되지 않은 경우에만 Grok 순서로 넘어갑니다. 이미 제출했을 가능성이 있으면 자동으로 새 작업을 시작하지 않습니다. 공급자별 허용 범위와 과금 방식이 다르므로 한쪽만 허용한다면 `provider`를 지정하세요. `account`로 계정을 지정할 때도 공급자를 함께 지정합니다.

| 입력 | 용도 | 예시 |
| --- | --- | --- |
| `firstFramePath` | 시작 이미지 | 빈 유리잔 |
| `keyframes` | 중간 이미지 1~4장과 각 시각 | 5초에 절반 찬 유리잔 |
| `lastFramePath` | 끝 이미지 | 가득 찬 유리잔 |
| `referenceImages` | 인물·제품·화풍 같은 공통 참고 자료와 역할 | 색상표, 제품 외관 |

아래 예시의 `@Image1`은 색상표입니다. 요청자는 일반 참고 자료만 1부터 번호를 매깁니다. 시작·중간·끝 이미지는 별도 필드에 한 번씩 넣습니다. 중간 시각은 0초와 영상 길이 사이에서 오름차순으로 지정합니다. 서버가 각 도구의 이미지 번호를 변환합니다.

```json
{
  "idempotencyKey": "glass-demo-take-01",
  "prompt": "Water fills the same glass in one steady pour. Fixed camera. Use the palette in @Image1.",
  "durationSeconds": 10,
  "firstFramePath": "/frames/empty.png",
  "keyframes": [{"path": "/frames/half.png", "timestampSeconds": 5}],
  "lastFramePath": "/frames/full.png",
  "referenceImages": [{"path": "/frames/palette.png", "role": "Color palette"}]
}
```

Muse에는 시작 이미지, 일반 참고 자료, 시간순 중간 이미지, 끝 이미지 순으로 전달합니다. 각 역할과 시점을 프롬프트에도 적습니다. Grok에는 시작·끝 이미지와 중간 시각을 전용 도구 인수로 보냅니다. 두 방식 모두 결과의 시각과 구도가 정확히 일치한다는 보장은 없습니다. 실제 화면을 검증하려면 생성된 MP4를 `video_understand`로 확인하세요.

| 경로 | 길이와 화면비 | 추가 조건 |
| --- | --- | --- |
| 기본 `auto` | 4~15초, 16:9·9:16·1:1·4:3·3:4 | 기본 4초·16:9, 일반 참고 최대 14장 |
| `muse` | 4~30초, 21:9 추가 | 프레임 포함 총 20장, `previous_video`로 이어 만들기 |
| `grok` | 1~15초, 3:2·2:3 추가 | 일반 참고 최대 14장, 480p·720p, 텍스트 또는 시작 이미지 단독은 1080p 가능 |

자동 폴백으로 Grok API 키를 사용하려면 해당 키를 Grok 영상 생성 호출 순서에 직접 추가하세요. 자동 경로와 Grok에서 중간 프레임끼리는 1/3초 이상 간격을 둡니다.

두 결과를 모두 Hub에서 생성할 때는 `provider`를 각각 `muse`와 `grok`으로 지정하고 다른 키를 씁니다. 이미지에서도 `codex`와 `gemini`를 각각 지정합니다. 첫 요청 전에 두 경로에서 입력을 모두 받을 수 있는지 확인합니다. 각 결과에 사용량이 따로 발생합니다. 실패한 쪽만 해당 키로 조회합니다. 도구를 직접 지정하면 해당 도구의 입력 형식과 기본값을 따릅니다. 관리형 MCP는 지원하지 않는 필드가 있으면 제출 전에 거절합니다.

- `llm_muse_video`는 기본 4초입니다. `referenceImages`의 역할과 `@Image1`부터 시작하는 번호로 처음·중간·끝을 지정합니다. `previous_video`로 이어 만들 수 있습니다.
- `llm_grok_video`는 기본 6초입니다. `firstFramePath`, `keyframes`, `lastFramePath`를 지원합니다. 참고 이미지는 `<IMAGE_0>`부터, 시작 이미지가 있다면 `<IMAGE_1>`부터 셉니다. `previous_video`는 지원하지 않습니다.

## 오디오 분석

`audio_understand`는 음성, 효과음, 환경음, 음악과 믹스를 직접 듣습니다. Hub는 파일명을 A1, A2 순으로 가리고 선택한 음원과 질문을 공급자에게 보냅니다. 질문에 적은 내용은 모델도 보므로 비공개 제작 메모와 불필요한 정보는 빼세요. 화면과의 관계가 중요할 때는 `video_understand`에 `audio:true`를 사용하세요.

- **제작 의도가 있으면** 필요한 장면과 목표만 `question`에 담으세요. “A1은 화를 꾹 누르는 대사, A2는 얼음 파편이 깨지는 마법이야. 그렇게 들려?”처럼 파일별로 지정하거나 여러 후보에 공통 기준을 줄 수 있습니다. 모델은 들리는 단서를 기준으로 맞는 점과 어긋나는 점을 설명합니다. 더 가깝게 들리는 해석이 있으면 근거를 덧붙이고, 불명확하면 판단을 유보합니다.
- **설명이 없으면** 들리는 그대로 분석합니다. 질문을 생략해도 됩니다. 후보 용도를 나열만 하면 파일마다 하나씩 배정하지 않습니다.
- **블라인드로 들을 때는** 대본, 목표, 파일명과 힌트를 질문에서 빼세요. 스킬은 허용된 경로와 공급자 안에서 해당 맥락을 보지 않은 세션을 사용합니다. 기본 도구에 경로가 드러지는 등 가릴 수 없는 단서가 있으면 그 한계를 알립니다. 나중에 첫인상과 목표를 비교할 때는 저장된 결과를 쓰세요. 별도로 맥락을 알려 주고 다시 듣게 할 때만 새 작업 키로 요청하세요.

보통 한 공급자에 한 번만 요청합니다. `clips[].observations`와 `segments`에서 어떤 근거가 들렸는지, `answer`에서 제작 의도에 대한 판단을 확인하세요. 설명이 해석에 영향을 줄 수 있으며 배우의 실제 심리나 감정을 확정할 수는 없습니다.

```json
{
  "audioFiles": [
    "/work/project/attack-a.wav",
    { "path": "/work/project/attack-b.ogg", "startSeconds": 0.25, "endSeconds": 2.8 }
  ],
  "question": "첫 타격의 무게감과 잔향이 어떻게 달라? 반복 재생하면 거슬릴 부분도 알려 줘.",
  "timeline": "detailed",
  "idempotencyKey": "attack-comparison-01"
}
```

### 시간에 따른 변화

| `timeline` | 요청 예시 | 파일별 결과 |
| --- | --- | --- |
| `auto` (기본) | “이 효과음 어때?” | 타격과 잔향 등 중요한 변화만 최대 4개 |
| `detailed` | “악기가 들어오고 빠지는 순서를 구간별로 짚어 줘.” | 반복과 겹치는 소리까지 최대 12개 |
| `off` | “시간 표시는 빼고 전체 인상만 알려 줘.” | 전체 평가만 제공하고 `segments` 생략 |

모든 모드에서 한 번의 청취 요청으로 답합니다. 구간 수는 상한이며 일정한 간격으로 나누지 않습니다. 상세 모드는 응답이 길어질 수 있으므로 세밀하게 비교할 때는 관심 구간을 좁혀 주세요.

예를 들어 3~17초를 골랐다면 아래 첫 엔진음은 **원본의 약 5.3~7.5초**입니다. 3초를 더하지 마세요. `clips[].segments`에는 시작 시각 순서로 다음과 같은 항목이 들어갑니다.

```json
{
  "startSeconds": 5.3,
  "endSeconds": 7.5,
  "description": "첫 엔진음이 크게 솟았다가 멀어집니다.",
  "source": "model_estimate"
}
```

- 시간과 반복 횟수는 청취 모델이 추정합니다. 구간은 서로 겹칠 수 있고, 빈틈이 무음을 뜻하지는 않습니다. 정밀한 편집점은 원본에서 확인하세요.
- `[]`는 따로 짚을 변화가 보고되지 않았다는 뜻입니다. 시각이 유효하지 않으면 해당 항목만 제외하고 `warnings`에 알립니다. 유효한 구간이 하나도 없거나 모델이 구간을 누락해도 전체 평가는 유지합니다. 오디오 전달이나 청취 자체를 확인하지 못한 파일에는 구간을 붙이지 않습니다.
- `analysis_status`는 기존 기록을 그대로 돌려줍니다. 이전 버전의 기록에는 구간이 없을 수 있습니다. 기본값을 생략한 요청과 `auto`는 같은 키로 복구할 수 있습니다. 모드를 바꿔 새로 분석할 때는 새 키를 사용하세요.

### 입력과 청취 확인

- `audioFiles`는 허용된 작업 폴더, Hub 교환 폴더 또는 Hub 미디어 결과의 절대 경로입니다. 모노 또는 스테레오 WAV, MP3, OGG, Opus, FLAC, AAC, M4A를 지원합니다. 파일 크기는 각 128 MiB, 합계 256 MiB까지입니다. 1~24개를 순서대로 보내고 구간은 파일별 초 단위로 지정합니다. 끝 시각은 포함하지 않습니다. 한 요청의 합계는 600초까지입니다.
- 기본은 Codex의 GPT-6.3 Astra입니다. `provider: "gemini"`는 Antigravity의 Gemini Neon입니다. 둘 다 로그인 계정만 사용합니다. 두 모델을 요청하면 같은 파일을 같은 순서로 두 번 비교하고 키는 다르게 지정합니다. 다른 공급자로 자동 전환하지 않습니다. **호출 순서 → 공급자 → 오디오 분석**, **모델·CLI → 공급자 → 오디오 분석**에서 계정 순서와 추론 강도를 따로 정합니다. 기본 강도는 `medium`이고 요청의 `effort`가 우선합니다.
- 선택한 소리와 질문이 해당 공급자에게 전송됩니다. 원본 파일 이름과 메타데이터는 청취용 복사본에 넣지 않습니다. Codex는 작업별 읽기 전용 MCP에서 소리 조각만 받아 확인합니다. Gemini는 별도 폴더에서 지정된 WAV를 `read_file`로 열고 실제 미디어의 바이트를 대조합니다. Hub는 임시 파일을 정리하고 새 Antigravity 대화의 삭제를 시도합니다. 정리가 확인되지 않으면 경고합니다. 분석문, 파일명, 구간과 측정치는 Hub의 로컬 작업 기록에 남습니다.
- 짧은 PCM16 WAV는 바로 읽습니다. 그 외 디코딩이나 긴 미리 듣기는 Hub 컴퓨터의 FFmpeg를 사용합니다. `transport: "auto"`는 Codex에서 긴 녹음이 있거나 조각이 너무 많으면 묶음 전체에 192 kb/s MP3를 사용합니다. 잡음이나 루프 경계처럼 작은 차이를 확인할 때는 짧은 구간에 `transport: "pcm"`을 지정하세요. 한 요청은 최대 52조각입니다. `normalize`는 기본적으로 꺼져 있습니다. 켜면 듣기용 파일의 피크만 약 −1 dBFS로 맞춥니다. 체감 음량은 다를 수 있습니다.
- 각 `clips`의 `file`, `id`, `observations`를 대조합니다. `delivered`와 `missing`은 원본 파일의 구간입니다. `audioObserved`는 해당 구간 전부의 오디오 전달과 모델의 청취 보고를 함께 확인한 것입니다. 모든 순간을 정확히 인식했다는 보장은 없습니다. `access: "transcript"`는 전사만 확인한 경우입니다. 파일이 빠지면 전체 비교를 성공으로 처리하지 않습니다. 디지털 무음은 파일이 전달되지 않은 경우와 구분해 표시합니다.
- `peakDbfs`, `rmsDbfs`, `nearSilent`와 `quietTailSeconds`는 음량 조정 전 디코딩한 샘플의 로컬 측정치입니다. 디지털 무음의 dB 값은 `null`입니다. 감정과 공간감은 청취자의 해석이고 시각은 근삿값입니다. 파일의 정확한 루프 연결이나 게임 내에서의 재생은 별도로 확인하세요.
- 중단되면 같은 허브에 `analysis_status`를 호출해 원래 `nonce` 또는 `idempotencyKey`로 조회합니다. 영상 분석과 키 공간을 공유합니다. 실패한 작업의 명시적 재시도만 `retryFailed: true`를 사용하세요.

## Codex Video Understanding

**모든 `video_understand` 요청에는 ChatGPT로 로그인한 [Codex CLI](https://developers.openai.com/codex/cli/)와 Video Understanding 플러그인이 필요합니다.** 화면이나 메타데이터만 요청해도 같은 조건이 적용됩니다. 구간을 지정하거나 소리를 꺼도 플러그인이 원본 전체를 OpenAI에 전송할 수 있습니다. 오프라인 처리가 필요하면 로컬 도구를 사용하세요.

플러그인이 없다면 해당 컴퓨터에서 `node bin/ai-account-hub.js enable-video codex-local`을 실행합니다. `codex-local`은 사용할 로그인 계정의 호출 ID로 바꾸세요. 마켓플레이스나 조직 정책에 따라 설치가 제한될 수 있습니다. 허브는 Codex app-server의 `plugin/installed`로 설치·활성화 상태를 확인하고, 구형 CLI에서는 로컬 스킬 캐시와 `codex plugin list --json`도 사용합니다.

**호출 순서 → Codex → 영상 분석**에서 로그인 계정을 정합니다. 플러그인이 없거나 꺼져 있으면 다음 로그인 후보를 확인합니다. `account`에 호출 ID를 지정하면 해당 계정만 사용합니다. [계정 선택과 이전 설정](operations.md#영상-분석-계정-선택)

**모델 · CLI → Codex → 영상 분석**에서 기본 모델과 추론 강도를 지정합니다. 단건 호출의 `model`과 `effort`가 우선합니다. 예를 들어 `"model":"gpt-6.3-astra","effort":"high"`를 쓸 수 있습니다.

| mode | 입력 | 용도 |
| --- | --- | --- |
| `summary` | `videoPath` | 한 영상의 개요와 주요 장면 |
| `query` | `videoPath`, `question` | 구체적인 질문 또는 특정 장면 탐색 |
| `interval` | `videoPath`, `startSeconds`, `endSeconds` | 원본 기준 절대 시간 구간 분석 |
| `compare` | `videoPath`, `comparePath` | 서로 다른 두 파일의 내용이나 연결부 비교 |
| `metadata` | `videoPath` | 길이, 해상도, 원본 프레임률, 오디오 트랙 유무만 확인합니다. `question`과 `audio`는 생략합니다. |

```json
{
  "videoPath": "/srv/approved/shot-a.mp4",
  "mode": "interval",
  "startSeconds": 1.5,
  "endSeconds": 2.5,
  "question": "화면의 색이 전환되는 시점을 알려줘.",
  "audio": false,
  "idempotencyKey": "demo-transition-01"
}
```

입력은 절대 경로의 MP4 또는 WebM입니다. `/srv/approved`는 관리자가 `AI_HUB_WORKSPACES`에 허용했다는 예시입니다. Windows에서는 `C:/approved/shot-a.mp4`처럼 표기할 수 있습니다. URL을 자동 다운로드하지 않습니다. 기본 제한은 10분, 최대 60분입니다.

Hub 경로에서 영상 스킬은 사용자가 묻는 시점과 내용을 정리해 한 번의 요청으로 보냅니다. 허브는 영상을 직접 볼 수 있는 모델에 전체 흐름 파악, 움직임의 세부 구간, 작은 글자 확대, 음향 확인 절차를 지시합니다. 실제 샘플링은 모델이 결정합니다. 호출한 클라이언트에는 답변과 관찰 기록이 돌아오며 원본 프레임, 오디오, 다음 페이지 커서가 전달되지는 않습니다. ChatGPT의 `sediment://` 참조도 직접 사용할 수 없습니다.

`answer`는 분석 답변이며 `clips`는 파일별 관찰 기록입니다. 허브는 `codex exec --json`의 호출 기록으로 각 파일에 대해 실제로 확인한 내용을 검증합니다.

- 화면을 분석한 경우 `source`는 `codex_apps.video_understanding.video_view`입니다. 구간 분석은 지정한 범위 안의 프레임이 필요하고 비교는 두 파일 모두 프레임이 필요합니다. `clips`에서 프레임 수와 페이지 수, 관찰한 시각을 확인하세요. `timestampsTruncated:true`이면 `timestamps`에 처음 40개만 표시됩니다. 드문드문 살핀 영상에서는 짧은 사건을 놓칠 수 있습니다.
- `metadata`는 `codex_apps.video_understanding.get_metadata`가 반환한 속성만 사용합니다. `hasAudio`는 오디오 트랙 유무를 나타냅니다. 트랙이 있어도 녹음에 실제로 소리가 있는지는 이 모드에서 판단할 수 없습니다.
- 대사·음악·효과음을 확인하려면 `audio:true`를 지정하세요. `audioObserved:false`이면 오디오를 확인하지 못한 상태입니다. `requestedAudioRanges`는 오디오가 반환된 요청의 시간 범위입니다. 구간 전체를 들었는지, 소리가 언제 시작됐는지까지 보증하지 않습니다. 40개를 초과하면 `requestedAudioRangesTruncated`를 표시합니다. 정확한 동기화가 필요하면 원본 파형을 대조하세요.

분석마다 `idempotencyKey`를 지정하세요. 생략하면 같은 입력으로도 새 분석이 시작됩니다. 연결이 끊기면 같은 허브에서 `analysis_status`에 `{"idempotencyKey":"demo-transition-01"}`을 보내세요. 이전 버전에서 API 키로 실행한 분석 결과도 원래 작업의 키 또는 `nonce`로 조회할 수 있습니다. `AI_HUB_CODEX_MODEL`에 다른 모델을 지정해 분석했던 작업은 업그레이드 후 입력 불일치가 생길 수 있으므로 `analysis_status`로 조회하세요. [재조회와 중복 방지](#재조회와-중복-방지)

## 이미지 생성과 편집

`image_generate`와 `image_edit`의 기본 공급자는 OpenAI입니다. [Hub 이미지 스킬](../skills/hub-imagegen/SKILL.md)에 “Hub MCP로 나노바나나를 써 줘”라고 지정하면 `provider: "gemini"`를 보냅니다. “Gemini라고 적힌 간판을 그려 줘”처럼 이미지에 넣을 문구나 피사체에 이름이 등장해도 공급자 지정으로 해석하지 않습니다. MCP를 직접 호출할 때는 `provider`로 선택하세요. 허브가 프롬프트를 검색해 공급자를 바꾸지는 않습니다.

| `provider` | 실행 방식 | 계정 순서 |
| --- | --- | --- |
| 생략, `openai`, `codex` | Codex 로그인 또는 OpenAI [Images API](https://developers.openai.com/api/docs/guides/image-generation) | `route codex image` |
| `gemini`, `nano-banana` | Antigravity CLI(`agy`) 로그인 전용 | `route antigravity image` |

계정 폴백은 선택한 공급자 안에서만 이뤄집니다. [호출 순서 설정](operations.md)을 참고하세요. 이미지 작업에는 사용량이나 비용이 발생할 수 있습니다. 결과물마다 고유한 `idempotencyKey`를 지정하고 복구할 때 같은 키로 `image_status`를 조회하세요.

새 이미지의 색상이나 구도만 참고하려면 `image_generate`에 `referenceImages`를 경로 배열로 보냅니다. 프롬프트에서 각 이미지의 순서와 역할을 설명하세요. `image_edit`에서는 `images[0]`이 편집 대상이고 나머지는 참고 자료입니다. 두 입력 형식을 섞으면 제출 전에 거부됩니다.

입력은 MCP 호스트에 있는 PNG, JPEG, WebP이며 파일당 최대 32 MiB, 전체 80 MiB입니다. 기본 제한 시간은 15분이고 최대 60분입니다. 기본 응답은 호스트의 `imagePath`와 메타데이터입니다. `includeImage:true`는 읽기 검증을 통과한 이미지를 MCP 이미지 콘텐츠로 함께 반환합니다. 클라이언트의 첨부 크기 제한에 유의하세요.

### OpenAI

다음 두 예시는 기본 공급자로 각각 제품 사진을 만들고 기존 사진을 편집합니다. 참고 자료와 편집 원본을 포함해 한 요청에 최대 16개까지 입력할 수 있습니다.

```json
{
  "prompt": "흰 배경에 청록색 도자기 잔 하나를 부드러운 창가 조명으로 촬영한 제품 사진",
  "idempotencyKey": "ceramic-product-01",
  "size": "1024x1024",
  "quality": "low",
  "format": "png",
  "includeImage": true
}
```

```json
{
  "images": ["/srv/approved/cup.png"],
  "prompt": "잔의 표면만 주황색으로 바꾸고 구도, 그림자, 손잡이와 배경은 유지해 주세요.",
  "idempotencyKey": "ceramic-edit-01",
  "includeImage": true
}
```

- `size`는 `auto`, `1024x1024`, `1536x1024`, `1024x1536`이며 호환 API 모델은 `2048x1152`처럼 사용자 지정 크기도 가능합니다. `quality`는 `auto`, `low`, `medium`, `high`이고 지원되는 GPT Image 2.5·2.6 Flare/Sunburst API 모델은 `xhigh`, `max`도 받습니다. [크기와 모델 조건](../skills/hub-imagegen/references/hub-controls.md)
- 투명 배경은 `background: "transparent"`와 PNG를 권장합니다. 결과의 `transparency`는 픽셀의 투명도 유무를 검사합니다. 테두리나 배경 분리 품질은 이미지를 직접 확인하세요. WebP는 `unverified`로 표시합니다.
- API에서만 `image_edit`의 `mask`로 첫 PNG와 같은 크기의 알파 채널 PNG 경로를 보낼 수 있습니다. 완전히 투명한 영역이 수정 대상입니다. 경계를 픽셀 단위로 보장하지 않으므로 보존할 부분을 프롬프트에 적고 결과도 검수합니다.
- API 기본 모델은 `gpt-image-2.6-flare`입니다. **이미지 · API 키**에 저장한 버전은 API 계정이 선택된 경우에만 적용됩니다. **이미지 · 로그인**은 Codex의 도구 호출 모델과 추론 강도를 지정합니다. 단건 요청에 `model`을 명시하거나 출력 형식을 JPEG 또는 WebP로 정하면 API 계정이 필요합니다. 로그인 계정과의 폴백을 허용하려면 `model`을 생략하고 PNG를 사용합니다.
- Codex 로그인 방식의 크기와 품질은 생성 지시입니다. `width`, `height`, `format`, `bytes`와 `sha256`은 실제 결과 기준입니다. `requestedSize`, `warning`도 확인하세요. 원본의 크기를 강제로 변환하지 않습니다.
- 공급자 지정 없이 파츠 분리를 요청하면 기본 OpenAI 경로에서 `background: "transparent"`와 편집 프롬프트로 분리할 대상과 유지할 위치를 설명합니다. 이때 `extractPart`는 생략합니다.

### Gemini와 나노바나나

MCP 호스트에 Antigravity CLI를 설치하고 허브에서 Antigravity 계정으로 로그인하세요. **호출 순서 → Antigravity → Nano Banana · 이미지 생성·편집**에서 계정 순서를 정합니다. **모델 · CLI → Antigravity → Nano Banana**에서 선택한 Gemini 모델이 [내장 `image-generator`](https://antigravity.google/docs/subagents/)에 생성·편집을 맡깁니다. 허브는 Nano Banana의 세부 버전을 고정하지 않으며 Google API 키를 사용하지 않습니다.

“Hub MCP로 나노바나나를 써서 참고 사진 색상을 살린 새 찻잔 일러스트를 그려 줘”라는 요청에는 `image_generate`를 사용합니다.

```json
{
  "provider": "gemini",
  "referenceImages": ["/srv/approved/palette.png"],
  "prompt": "이미지 1의 청록색과 살구색을 사용해 새 찻잔과 받침을 정사각형 구도의 수채화로 그려 주세요.",
  "idempotencyKey": "cup-gemini-01",
  "includeImage": true
}
```

- 참고 이미지 또는 편집 원본과 참고 이미지를 합쳐 **최대 3개**까지 입력합니다. 일반 편집은 위 예시의 `referenceImages`를 `images`로 바꾸고 원본을 첫 번째에 둔 뒤 `image_edit`로 요청하세요.
- `model`과 `mask`는 생략합니다. `size`와 `quality`는 생략하거나 `auto`로만 지정합니다. `format`은 생략하거나 `png`를 선호 형식으로 지정합니다. 반환된 PNG 또는 JPEG의 실제 `format`, `width`, `height`를 확인하세요. 투명 배경은 `background: "transparent"`로 요청합니다.
- 응답의 `provider`는 `antigravity`, `source`는 `agy.image-generator.generate_image`입니다. 허브는 생성 한 번을 요청하고 호출 기록에서 입력 순서와 결과 파일을 대조합니다. 내장 도구가 자체 검수 중 다시 생성하거나 기록을 확인할 수 없으면 성공으로 처리하지 않습니다. 사용량이 발생했을 수 있으므로 새 요청 전에 `image_status`로 조회하세요.

#### 파츠별 투명 PNG 분리

Google은 [나노바나나의 투명 배경과 피사체 분리](https://antigravity.google/blog/nano-banana-3/)를 지원합니다. 허브에서는 `image_edit`에 **원본 한 장**과 분리할 **파츠 하나**를 `extractPart`로 지정합니다. 허브가 원본 캔버스 크기와 위치를 유지한 투명 PNG를 요청합니다.

```json
{
  "provider": "gemini",
  "images": ["/srv/approved/avatar.png"],
  "extractPart": "화면에서 왼쪽에 보이는 눈 하나와 위쪽 속눈썹",
  "prompt": "보이는 눈의 위치와 크기, 선과 반사광을 유지해 주세요. 앞머리, 눈썹과 피부를 제외하고 나머지는 모두 투명하게 처리하세요.",
  "idempotencyKey": "avatar-eye-left-01",
  "includeImage": true
}
```

예를 들어 버튜버 캐릭터의 앞머리, 눈 한쪽, 가슴 장식을 나누려면 **같은 원본으로 세 번** 요청합니다. 파츠마다 `extractPart`, 프롬프트와 작업 키를 바꾸고 앞 작업의 분리 결과를 다음 입력으로 사용하지 마세요. 결과물은 파츠별 개별 이미지이며 PSD 내보내기는 지원하지 않습니다.

`transparency: "verified"`와 `canvasAlphaVerified: true`를 함께 확인하세요. 검증 범위는 투명한 픽셀의 존재와 원본 캔버스 크기 일치까지입니다. 각 결과를 원본에 겹쳐 위치와 경계가 맞는지, 머리카락에 가려진 눈처럼 원래 보이지 않던 부분이 누락되거나 새로 그려졌는지 살펴보세요. 픽셀 단위 일치는 보장되지 않습니다. 확인 값이 없거나 검증에 실패하면 `warning`과 결과 파일을 먼저 확인하고 자동으로 재생성하지 마세요.

## 재조회와 중복 방지

이 도구들은 같은 Hub에서 실행한 작업만 조회합니다. 네이티브 작업은 처음 사용한 서비스에서 확인하세요. 응답이 없거나 거부된 요청을 다른 경로로 다시 보내지 마세요.

| 작업 | 조회 도구 |
| --- | --- |
| 영상 분석 | `analysis_status` |
| 이미지 생성·편집 | `image_status` |
| Muse·Grok 영상 생성 | `video_status` 또는 기존 `llm_video_status` |
| OpenAI Sound 효과음·환경음·연주곡 생성과 이어 만들기 | `sound_status` |

```json
{"idempotencyKey":"ceramic-product-01"}
```

`nonce`와 `idempotencyKey` 중 하나만 지정합니다. 생성에 사용한 호스트와 같은 관리 폴더에서 조회해야 합니다. 두 컴퓨터가 서로의 키를 공유하지 않으므로 호스트를 바꿔서 재시도하지 마세요. `image_status`에도 `includeImage:true`를 지정할 수 있습니다. 긴 작업 중 연결이 끊어지면 조회 도구를 먼저 사용하세요.

`video_status`와 `llm_video_status`의 `ok: true`는 조회가 성공했다는 뜻입니다. `status`가 `completed`이고 `videoPath` 파일이 검증됐을 때만 생성이 완료된 것으로 판단합니다.

`video_generate`는 항상 작업 키를 받습니다. 기존 `llm_muse_video`와 `llm_grok_video`에서만 키를 생략할 수 있습니다. 이때 허브는 공급자, 생성 설정, 프롬프트, 이미지 내용·순서·역할, 키프레임 시점, 이어 만들 원본으로 같은 요청을 찾습니다. 입력이 같으면 키 없이 다시 호출해 기존 작업을 조회할 수 있습니다. 키나 호스트가 바뀌면 별도 유료 작업이 될 수 있습니다.

- `completed`면 저장된 결과를 사용합니다. 파일이 사라졌거나 바뀌어 무결성을 확인할 수 없으면 이미지 조회가 `unknown`으로 돌아올 수 있습니다.
- `running`이면 같은 작업을 계속 확인합니다. `unknown`이면 결과가 남아 있는지 확인합니다. 다른 키로 다시 제출하면 중복 과금될 수 있습니다. 공급자의 작업 내역도 확인하세요.
- 분석만 `retryFailed:true`로 실패 또는 중단된 작업을 같은 입력과 키로 다시 실행할 수 있습니다. 분석을 다시 실행하면 해당 계정 사용량이 발생할 수 있습니다.
- Muse의 `submission.verified`는 실제 네이티브 도구 인수를 확인했다는 의미입니다. `matchesRequest`는 이미지 순서와 이전 영상 참조를 비교합니다. 지시가 문장 단위로 유지됐는지는 `submission.prompt`에서 확인합니다. 영상이 실제로 같은 구도와 시각을 재현했는지는 별도로 확인하세요.

## 하네스에서 스킬 사용

[오디오 분석](../skills/hub-audio-understanding/SKILL.md), [사운드 생성](../skills/hub-soundgen/SKILL.md), [영상 생성](../skills/hub-videogen/SKILL.md), [영상 분석](../skills/hub-video-understanding/SKILL.md), [이미지 생성·편집](../skills/hub-imagegen/SKILL.md), [X 검색](../skills/hub-x-search/SKILL.md) 지침을 관리형 MCP 리소스로 제공합니다. 로컬 스킬 자동 선택이 필요한 클라이언트는 [스킬 설치와 업데이트](skills.md#클라이언트에-설치하거나-업데이트하기)를 참고하세요. 기본 `imagegen`과 공식 Sound는 그대로 유지합니다. 스킬 설치에는 키가 필요하지 않습니다.
