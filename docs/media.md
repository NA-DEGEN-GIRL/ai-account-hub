# 영상 분석과 이미지 도구

관리 서버는 기존 라우터 도구 17개와 계정·미디어 도구 6개를 제공합니다. MCP의 `tools/list`가 실제 설치본의 입력 스키마입니다. 서버가 실행 중인 컴퓨터의 로컬 경로를 사용합니다. 영상과 이미지를 해당 공급자에게 전송할 수 있으므로, 외부 반출을 허용한 파일만 사용합니다.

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

Streamable HTTP를 쓰려면 Windows에는 `http://127.0.0.1:4765/mcp`, Ubuntu 사용자 서비스에는 `http://127.0.0.1:4766/mcp`를 설정합니다. 클라이언트의 비밀 저장소에서 `Authorization: Bearer <MCP_KEY>` 헤더를 주입합니다. 이 값은 `node bin/ai-account-hub.js token mcp`로 해당 호스트에서만 확인하세요. POST 기반의 무상태 연결이며 동영상이나 이미지 작업은 수 분이 걸릴 수 있습니다. 도구 호출 제한 시간을 생성 제한보다 길게 설정합니다. 키가 다른 두 서버를 연결할 때는 서버 이름을 달리 지정하세요.

MCP가 아직 연결되지 않은 경우 프로젝트 루트에서 `node bin/ai-account-hub.js call TOOL`로 같은 입력 스키마를 시험합니다. Linux는 `node bin/ai-account-hub.js call hub_accounts < args.json`, PowerShell 7은 `Get-Content -Raw -Encoding utf8 args.json | node bin/ai-account-hub.js call hub_accounts`처럼 사용합니다. `hub_accounts`의 입력은 `{}`입니다. CLI 단건 호출은 응답의 JSON 부분만 출력합니다.

## Codex Video Understanding

**소리·음악·대사는 Codex 로그인으로만 분석합니다.** `audio:true`이면 호출 순서의 API 키를 업로드 전에 건너뜁니다. 특정 키에 고정했거나 로그인 계정이 없으면 `VIDEO_API_AUDIO_REQUIRES_CODEX_LOGIN`을 확인하세요. 소리를 빼고 자동 재제출하지 않습니다. 화면·메타데이터에는 API 키를 선택할 수 있습니다. API 자체는 소리를 지원하지만 짧은 시험 영상에서 위치 오차가 반복돼 허브의 신규 분석에 이 제한을 적용했습니다. 이전 API 작업은 계속 조회할 수 있습니다.

`video_understand`는 선택한 계정에 따라 다음 두 방식으로 영상을 분석합니다. MCP 클라이언트는 두 방식에서 동일한 요청 형식을 사용하고 응답의 `source`로 실제 분석 경로를 확인할 수 있습니다.

| 계정 | 분석 방법 | 응답의 `source` |
| --- | --- | --- |
| Codex 로그인 | [Codex CLI](https://developers.openai.com/codex/cli/)의 `codex exec --json`과 Video Understanding 플러그인 | `codex_apps.video_understanding.video_view` |
| OpenAI API 키 | [Responses API의 서버 실행 방식](https://developers.openai.com/api/docs/guides/tools-video-understanding)과 `gpt-6.3-astra` | `openai.responses.video_read` |

기본 순서에서는 로그인 계정만 사용합니다. 로그인 계정이 없어도 API로 자동 전환하지 않습니다. 한 번만 API를 쓰려면 요청에 `"account":"api-01"`처럼 **활성화된 키 계정의 호출 ID**를 지정하세요. API 키 원문을 입력하지 마세요. 계속 쓰려면 **호출 순서 → Codex → 영상 분석**에서 키 계정을 명시적으로 추가하고 저장합니다. [순서 지정 예시](operations.md#영상-분석-계정-선택)

**API 분석은 유료이며 파일당 최대 512 MiB입니다.** 허브는 OpenAI Files API에 원본 전체를 업로드합니다. `interval`이나 `audio:false`는 분석 지시로, 업로드 전에 영상을 자르거나 오디오 트랙을 제거하지 않습니다. `compare`는 두 파일 모두 전송합니다. 허브는 업로드할 때 2시간 후 만료를 요청하고 Responses API에 `store:false`를 설정합니다. 성공 여부와 관계없이 업로드한 파일의 삭제를 시도하며 삭제를 확인하지 못하면 경고를 남깁니다.

**모델 · CLI → Codex → 영상 분석**에서 두 방식이 공유하는 기본 모델과 추론 강도를 지정합니다. 단건 호출의 `model`과 `effort`가 우선합니다. 예를 들어 `"model":"gpt-6.3-astra","effort":"high"`를 쓸 수 있습니다.

로그인 방식은 ChatGPT로 로그인한 Codex 프로필과 플러그인이 필요합니다. 플러그인이 없다면 해당 컴퓨터에서 `node bin/ai-account-hub.js enable-video codex-local`을 실행합니다. 마켓플레이스나 조직 정책에 따라 설치가 제한될 수 있습니다. 허브는 Codex app-server의 `plugin/installed`로 설치·활성화 상태를 확인하고, 구형 CLI에서는 로컬 스킬 캐시와 `codex plugin list --json`도 사용합니다. 플러그인이 없거나 꺼진 경우 다음 후보를 확인합니다. API 방식은 Codex 플러그인이 필요 없습니다.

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

영상 스킬은 사용자가 묻는 시점과 내용을 정리해 한 번의 요청으로 보냅니다. 허브는 영상을 직접 볼 수 있는 모델에 전체 흐름 파악, 움직임의 세부 구간, 작은 글자 확대, 음향 확인 절차를 지시합니다. 실제 샘플링은 모델이 결정합니다. 호출한 클라이언트에는 답변과 관찰 기록이 돌아오며 원본 프레임, 오디오, 다음 페이지 커서가 전달되지는 않습니다. ChatGPT의 `sediment://` 참조도 직접 사용할 수 없습니다.

`answer`가 모델의 답변입니다. `clips`에는 파일별로 관찰한 프레임 수, 페이지 수, 방문 시각과 오디오 확인 여부가 들어갑니다. 로그인 방식은 도구가 반환한 이미지가 요청한 파일의 호출 기록에 연결되는지 확인하고, API 방식은 업로드한 파일의 `video_read` 호출과 반환된 프레임 시각을 대조합니다. 구간 분석은 지정한 범위 안의 프레임이 확인되어야 하고, 비교는 양쪽 파일에 모두 프레임이 있어야 합니다. `timestamps`는 앞쪽 최대 40개를 보여 줍니다. `audio:true`를 요청해도 `audioObserved:false`이면 소리를 확인할 수 없습니다. 오디오를 읽은 경우에도 모델이 답한 소리의 시작·종료 시각은 추정치입니다.

`metadata`는 예외로 프레임 없이 검증된 메타데이터만 사용합니다. 로그인에서는 `source`가 `codex_apps.video_understanding.get_metadata`입니다. API도 전체 파일을 업로드하고 비용이 들 수 있습니다. `hasAudio`는 트랙 유무이고 `audioObserved`는 분석 도구에 실제 소리가 전달된 구간이 있는지를 나타냅니다. `timestampsTruncated`가 참이면 전체 관찰 시각 중 처음 40개만 표시됩니다.

API 결과의 `audioStartSeconds`는 도구가 읽은 오디오 구간의 시작 시각입니다. 실제 발화나 효과음이 시작된 시각과 다를 수 있습니다. 영상 길이를 확인하지 못하면 전체 구간을 살펴봤는지 검증할 수 없다는 경고도 표시합니다. 로그인 결과의 `requestedAudioRanges`는 소리를 반환한 요청의 범위입니다. 실제로 해당 구간 전체를 들었다는 뜻은 아닙니다. 40개를 초과하면 `requestedAudioRangesTruncated`를 표시합니다. 정확한 시작점과 종료점은 원본 파형을 대조하세요. API가 전체 영상에서 소리 위치를 잘못 추정한 사례는 [검증 기록](verification.md)에 있습니다.

분석마다 `idempotencyKey`를 지정하세요. 생략하면 같은 입력으로도 새 분석이 시작됩니다. 연결이 끊기면 같은 허브에서 `analysis_status`에 `{"idempotencyKey":"demo-transition-01"}`을 보내세요. API 접수 여부가 불분명한 경우 허브는 다른 계정으로 자동 재제출하지 않습니다. [재조회와 중복 방지](#재조회와-중복-방지)

허브는 업로드 직후 원본이 바뀐 것을 감지하면 API 분석 요청을 보내지 않습니다. 요청을 보낸 뒤 원본이 바뀌었다면 이미 완료된 답변을 저장하고 업로드한 사본을 기준으로 분석했다는 경고를 남깁니다. 이 경우 `analysis_status`로 기존 답변을 읽을 수 있습니다.

## 이미지 생성과 편집

`image_generate`와 `image_edit`는 OpenAI [Images API](https://developers.openai.com/api/docs/guides/image-generation) 또는 Codex 로그인 계정의 내장 이미지 생성 도구를 사용합니다. 계정 순서를 명시하는 방법은 [설치와 운영](operations.md)에 있습니다. 유료 호출이므로 작업마다 안정적인 `idempotencyKey`가 필요합니다.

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

새 이미지를 만들면서 색상이나 구도만 참고하려면 `image_generate`에 `referenceImages`를 경로 배열로 보냅니다. 프롬프트에서 각 이미지의 순서와 역할을 설명하세요. `image_edit`에서는 `images[0]`이 편집 대상이고 나머지는 참고 자료입니다. 두 입력 형식을 섞으면 제출 전에 거부됩니다.

```json
{
  "images": ["/srv/approved/cup.png"],
  "prompt": "잔의 표면만 주황색으로 바꾸고 구도, 그림자, 손잡이와 배경은 유지해 주세요.",
  "idempotencyKey": "ceramic-edit-01",
  "includeImage": true
}
```

- PNG, JPEG, WebP를 1~16개 입력할 수 있습니다. 파일당 최대 32 MiB, 전체 80 MiB입니다. 기본 제한은 15분이고 최대 60분입니다.
- `size`는 `auto`, `1024x1024`, `1536x1024`, `1024x1536`이며 호환 API 모델은 `2048x1152`처럼 사용자 지정 크기도 가능합니다. `quality`는 `auto`, `low`, `medium`, `high`이고 지원되는 GPT Image 2.5·2.6 Flare/Sunburst API 모델은 `xhigh`, `max`도 받습니다. [크기와 모델 조건](../skills/hub-imagegen/references/hub-controls.md)
- 투명 배경은 `background: "transparent"`와 PNG를 권장합니다. 결과의 `transparency`는 픽셀의 투명도 유무를 검사합니다. 테두리나 배경 분리 품질은 이미지를 직접 확인하세요. WebP는 `unverified`로 표시합니다.
- API에서만 `image_edit`의 `mask`로 첫 PNG와 같은 크기의 알파 채널 PNG 경로를 보낼 수 있습니다. 완전히 투명한 영역이 수정 대상입니다. 경계를 픽셀 단위로 보장하지 않으므로 보존할 부분을 프롬프트에 적고 결과도 검수합니다.
- API 기본 모델은 `gpt-image-2.6-flare`입니다. **이미지 · API 키**에 저장한 버전은 API 계정이 선택된 경우에만 적용됩니다. **이미지 · 로그인**은 Codex의 도구 호출 모델과 추론 강도를 지정합니다. 단건 요청에 `model`을 명시하거나 출력 형식을 JPEG 또는 WebP로 정하면 API 계정이 필요합니다. 로그인 계정과의 폴백을 허용하려면 `model`을 생략하고 PNG를 사용합니다.
- Codex 로그인 방식의 크기와 품질은 생성 지시입니다. `width`, `height`, `format`, `bytes`와 `sha256`은 실제 결과 기준입니다. `requestedSize`, `warning`도 확인하세요. 원본의 크기를 강제로 변환하지 않습니다.
- 기본 응답은 호스트의 `imagePath`와 메타데이터입니다. `includeImage:true`는 읽기 검증을 통과한 이미지를 MCP 이미지 콘텐츠로 함께 반환합니다. 클라이언트의 첨부 크기 제한에 유의하세요.

## 재조회와 중복 방지

| 작업 | 조회 도구 |
| --- | --- |
| 영상 분석 | `analysis_status` |
| 이미지 생성·편집 | `image_status` |
| Muse·Grok 영상 생성 | `llm_video_status` |

```json
{"idempotencyKey":"ceramic-product-01"}
```

`nonce`와 `idempotencyKey` 중 하나만 지정합니다. 생성에 사용한 호스트와 같은 관리 폴더에서 조회해야 합니다. 두 컴퓨터가 서로의 키를 공유하지 않으므로 호스트를 바꿔서 재시도하지 마세요. `image_status`에도 `includeImage:true`를 지정할 수 있습니다. 긴 작업 중 연결이 끊어지면 조회 도구를 먼저 사용하세요.

허브에서 영상을 생성할 때 `idempotencyKey`를 생략하면 공급자, 모델과 생성 설정, 프롬프트, 이미지의 내용·순서·역할, 키프레임 시점, 이어 만들 원본을 기준으로 같은 요청을 찾습니다. 같은 관리 폴더 내에서는 선택된 계정이나 전송 방식, 타임아웃이 바뀌어도 자동 재제출하지 않습니다. 키를 생략한 요청은 다시 키 없이 같은 입력으로 보내면 기존 작업을 조회할 수 있습니다. 수동으로 계정을 지정했는데 기존 기록과 일치하지 않으면 오류를 반환합니다. 입력 파일이 바뀌거나 키를 새로 지정하면 별도의 유료 작업이 될 수 있습니다. 기존 결과가 만료된 후에도 중복 방지 기록은 남습니다.

- `completed`면 저장된 결과를 사용합니다. 파일이 사라졌거나 바뀌어 무결성을 확인할 수 없으면 이미지 조회가 `unknown`으로 돌아올 수 있습니다.
- `running`이면 같은 작업을 계속 확인합니다. `unknown`이면 결과가 남아 있는지 확인합니다. 다른 키로 다시 제출하면 중복 과금될 수 있습니다. 공급자의 작업 내역도 확인하세요.
- 분석만 `retryFailed:true`로 실패 또는 중단된 작업을 같은 입력과 키로 다시 실행할 수 있습니다. 분석을 다시 실행하면 해당 계정 사용량이 발생할 수 있습니다.
- Muse의 `submission.verified`는 실제 네이티브 도구 인수를 확인했다는 의미입니다. `matchesRequest`는 이미지 순서와 이전 영상 참조를 비교합니다. 지시가 문장 단위로 유지됐는지는 `submission.prompt`에서 확인합니다. 영상이 실제로 같은 구도와 시각을 재현했는지는 별도로 확인하세요.

## 하네스에서 스킬 사용

[영상 분석 스킬](../skills/hub-video-understanding/SKILL.md)과 [이미지 스킬](../skills/hub-imagegen/SKILL.md)은 각 도구의 선택, 재조회와 결과 해석을 안내합니다. 대상 하네스의 스킬 폴더에 원하는 디렉터리를 등록하고 MCP를 연결합니다. 계정 선택과 재시도 정책은 서버가 관리합니다. 스킬 안에는 키가 필요하지 않습니다. 기존 개인 스킬을 덮어쓰거나 아직 개발 중인 클라이언트 구성을 바꾸지 않습니다.
