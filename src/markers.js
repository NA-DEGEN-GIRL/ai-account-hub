/**
 * Finds the answer between the start and done markers in pane or stdout text.
 *
 * TUIs render Markdown, so a marker can share a line with the answer when the
 * model does not leave a blank line around it, and reasoning summaries may
 * mention the markers before the real ones are printed. `confident` is false
 * when the pair found is not on lines of its own, so callers can wait for the
 * output to settle before trusting it. `raw` keeps the text as printed
 * (headless output has no TUI decoration to remove).
 */
export function locateMarkers(text, startMarker, doneMarker, { raw = false } = {}) {
  const value = String(text || "").replace(/\r/g, "");
  const starts = markerOccurrences(value, startMarker);
  const dones = markerOccurrences(value, doneMarker);
  const notFound = {
    started: starts.length > 0,
    completed: false,
    confident: false,
    doneWithoutStart: dones.length > 0 && starts.length === 0,
    answer: null
  };

  // The real start marker is normally a line of its own and comes after any
  // mention, so a later standalone start supersedes an earlier pair.
  const standaloneStarts = starts.filter((occurrence) => occurrence.standalone);
  let start;
  let done;
  if (standaloneStarts.length > 0) {
    start = standaloneStarts[standaloneStarts.length - 1];
    const after = dones.filter((occurrence) => occurrence.index > start.index);
    done = after.find((occurrence) => occurrence.standalone) || after[0];
  } else {
    done = dones.find((occurrence) => starts.some((candidate) => candidate.index < occurrence.index));
    start = done && starts.filter((candidate) => candidate.index < done.index).pop();
  }
  if (!start || !done) {
    return notFound;
  }
  return {
    started: true,
    completed: true,
    confident: start.standalone && done.standalone,
    doneWithoutStart: false,
    answer: textBetween(value, start.index + startMarker.length, done.index, raw)
  };
}

const QUOTE_CHARS = new Set(["`", '"', "'", "“", "”", "‘", "’"]);
const BULLET_ONLY = /^[\s●•⏺◆♦✦▸›>*–—-]*$/;

function markerOccurrences(text, marker) {
  const occurrences = [];
  let index = text.indexOf(marker);
  while (index !== -1) {
    const before = text[index - 1];
    const after = text[index + marker.length];
    // Skip quoted mentions and longer tokens that merely contain the marker.
    const quoted = QUOTE_CHARS.has(before) || QUOTE_CHARS.has(after);
    const embedded =
      (before !== undefined && /[A-Za-z0-9_]/.test(before)) ||
      (after !== undefined && /[A-Za-z0-9_-]/.test(after));
    if (!quoted && !embedded) {
      occurrences.push({ index, standalone: isStandaloneMarker(text, index, marker.length) });
    }
    index = text.indexOf(marker, index + marker.length);
  }
  return occurrences;
}

// Alone on its line apart from a TUI bullet, indentation, or a timestamp.
function isStandaloneMarker(text, index, length) {
  const lineStart = text.lastIndexOf("\n", index - 1) + 1;
  const newline = text.indexOf("\n", index + length);
  const lineEnd = newline === -1 ? text.length : newline;
  return (
    BULLET_ONLY.test(text.slice(lineStart, index)) &&
    /^[\s*]*$/.test(cleanPaneLine(text.slice(index + length, lineEnd)))
  );
}

function textBetween(text, from, to, raw) {
  const trimEnd = (line) => line.replace(/[ \t]+$/, "");
  const lines = text.slice(from, to).split("\n");
  // The rest of the start marker's row: a timestamp, or the closing "**" of
  // a bold marker, is not part of the answer.
  let head = (raw ? trimEnd(lines[0]) : cleanPaneLine(lines[0])).trim();
  if (/^[*_]+$/.test(head)) {
    head = "";
  }
  if (lines.length === 1) {
    return head;
  }
  let rest = lines.slice(1).map(trimEnd);
  if (!raw) {
    rest = rest
      // Tool-call output rows a TUI draws inside the answer.
      .filter((line) => !/^[ \t]*⎿/.test(line))
      // The bullet a TUI puts before each message block, at the left edge.
      .map((line) => line.replace(/^[●⏺•✦◆♦](?=[ \t])/, " "));
  }
  // What precedes the done marker on its row, unless it is just a bullet.
  if (BULLET_ONLY.test(rest[rest.length - 1])) {
    rest[rest.length - 1] = "";
  }
  const body = raw ? rest : stripCommonIndent(rest);
  const result = head ? [head, ...body] : body;
  while (result.length && result[0].trim() === "") {
    result.shift();
  }
  while (result.length && result[result.length - 1].trim() === "") {
    result.pop();
  }
  return result.join("\n").trimEnd();
}

export function headlessAnswer(output, startMarker, doneMarker) {
  const found = locateMarkers(output, startMarker, doneMarker, { raw: true });
  if (found.completed) {
    return found.answer;
  }
  // Only one marker: keep the side of it that holds the answer.
  let text = String(output || "").replace(/\r/g, "");
  const starts = markerOccurrences(text, startMarker);
  const dones = markerOccurrences(text, doneMarker);
  if (starts.length > 0) {
    text = text.slice(starts[starts.length - 1].index + startMarker.length);
  } else if (dones.length > 0) {
    text = text.slice(0, dones[0].index);
  }
  return text
    .split("\n")
    .filter((line) => {
      const bare = line.trim().replace(/^[*_]+|[*_]+$/g, "");
      return bare !== startMarker && bare !== doneMarker;
    })
    .join("\n")
    .trim();
}

function cleanPaneLine(line) {
  return line
    // A scrollbar column at the right edge.
    .replace(/[ \t]{2,}[█▌▐]+[ \t]*$/, "")
    .replace(/^[ \t]*[█▌▐]+[ \t]*$/, "")
    .replace(/[ \t]{2,}\d{1,2}:\d{2}\s*(?:AM|PM)[ \t]*$/i, "")
    .replace(/[ \t]{2,}(?:오전|오후)\s*\d{1,2}:\d{2}[ \t]*$/, "")
    .replace(/[ \t]+$/g, "");
}

function stripCommonIndent(lines) {
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) {
    return lines;
  }
  const common = Math.min(
    ...nonEmpty.map((line) => {
      const match = /^[ \t]*/.exec(line);
      return match ? match[0].length : 0;
    })
  );
  if (common <= 0) {
    return lines;
  }
  return lines.map((line) => line.slice(Math.min(common, line.length)));
}

// Match only a standalone receipt. A real answer can mention a file.
export function isFileReceipt(value) {
  const text = value?.trim().replace(/^[●⏺•✦◆♦\s*]+|[\s*.!。]+$/gu, "") || "";
  return /^(?:(?:the )?(?:answer|response)(?: (?:has been|was|is))? (?:written|saved)(?: (?:to|in) (?:the |a )?(?:answer |response )?file)?|(?:답변|응답)(?:을|를)?\s*파일에\s*(?:저장|작성)했습니다)$/iu.test(text);
}
