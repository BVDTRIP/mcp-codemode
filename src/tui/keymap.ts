const sequences: Record<string, string> = {
  "\x1b[A": "up", "\x1b[B": "down", "\x1b[C": "right", "\x1b[D": "left", "\x1bOA": "up", "\x1bOB": "down",
  "\x1bOC": "right", "\x1bOD": "left", "\x1b[5~": "pageUp", "\x1b[6~": "pageDown", "\x1b[Z": "shiftTab",
};
const controls: Record<string, string> = { "\x03": "ctrlC", "\t": "tab", "\r": "enter", "\n": "enter", "\x7f": "backspace", "\b": "backspace" };

export function createKeyParser() {
  let pending = "";
  return (chunk: string, flush = false): string[] => {
    pending += chunk;
    const keys: string[] = [];
    while (pending) {
      if (pending[0] === "\x1b") {
        if (pending.length === 1 && !flush) break;
        if (pending.length === 1) keys.push("escape");
        if (pending[1] === "[" || pending[1] === "O") {
          const seq = /^\x1b(?:\[|O)[0-?]*[ -/]*[@-~]/.exec(pending)?.[0];
          if (!seq && !flush && pending.length < 64) break;
          if (seq && sequences[seq]) keys.push(sequences[seq]);
          pending = seq ? pending.slice(seq.length) : "";
        } else {
          pending = pending.slice(2); // Ignore Alt combinations, not their printable suffix.
        }
        continue;
      }
      const char = String.fromCodePoint(pending.codePointAt(0)!);
      if (controls[char]) keys.push(controls[char]);
      else if (!/[\p{Cc}]/u.test(char)) keys.push(char);
      pending = pending.slice(char.length);
    }
    return keys;
  };
}
