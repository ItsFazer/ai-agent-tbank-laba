function workspacePath(path) {
  if (typeof path !== 'string' || /[\\:\x00-\x1f\x7f]/u.test(path) ||
      path.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Укажите относительный путь внутри /workspace без компонентов «.» и «..».');
  }
  return "/workspace/" + path.replaceAll("'", "'\"'\"'");
}

function workspaceFileCommand(path, operation) {
  return `set -eu
file='${workspacePath(path)}'
parent=\${file%/*}
if [ "$(realpath -e -- "$parent" && printf '.')" != "$(printf '%s\\n.' "$parent")" ] ||
   [ ! -d "$parent" ] || [ -L "$file" ]; then
  echo 'Путь должен вести в существующий каталог рабочей области без символических ссылок.' >&2
  exit 1
fi
${operation}`;
}

function readDirectoryCommand(path, depth) {
  const directory = path === '.' ? '/workspace' : workspacePath(path);
  return `set -eu
directory='${directory}'
if [ "$(realpath -e -- "$directory" && printf '.')" != "$(printf '%s\\n.' "$directory")" ] ||
   [ ! -d "$directory" ]; then
  echo 'Нужен существующий каталог внутри рабочей области без символических ссылок.' >&2
  exit 1
fi
temporary=$(mktemp /tmp/directory.XXXXXXXX)
trap 'rm -f -- "$temporary"' EXIT
find -P "$directory" -mindepth 1 -maxdepth ${depth} -printf '%y\\0%P\\0' > "$temporary"
base64 -w0 -- "$temporary"`;
}

export function createWorkspaceFiles(execute, textFileLimit) {
  async function runFile(command) {
    const outcome = await execute({ command });
    if (outcome.status !== 'exited' || outcome.exitCode !== 0 || outcome.stdoutTruncated) {
      const detail = outcome.error || outcome.stderr.trim() || outcome.status;
      throw new Error(`Ошибка файлового инструмента: ${detail}`);
    }
    return Buffer.from(outcome.stdout, 'base64');
  }

  async function entries(path, depth) {
    const data = await runFile(readDirectoryCommand(path, depth));
    const fields = data.toString('utf8').split('\0');
    const types = { d: 'directory', f: 'file', l: 'symlink' };
    const items = [];
    for (let index = 0; index + 1 < fields.length; index += 2) {
      items.push({ path: fields[index + 1], type: types[fields[index]] ?? 'other' });
    }
    return items.sort((left, right) => left.path.localeCompare(right.path));
  }

  return {
    async readText(path) {
      const bytes = await runFile(workspaceFileCommand(path, `
if [ ! -f "$file" ] || [ "$(stat -c %s -- "$file")" -gt ${textFileLimit} ]; then
  echo 'Нужен обычный файл размером до ${textFileLimit} байт.' >&2
  exit 1
fi
base64 -w0 -- "$file"`));
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    },
    async writeText(path, text) {
      if (typeof text !== 'string' || Buffer.byteLength(text) > textFileLimit) {
        throw new Error(`Передайте UTF-8 текст размером до ${textFileLimit} байт.`);
      }
      const encoded = Buffer.from(text).toString('base64');
      await runFile(workspaceFileCommand(path, `
if [ -e "$file" ] && [ ! -f "$file" ]; then exit 1; fi
temporary=$(mktemp -- "$parent/.write.XXXXXXXX")
trap 'rm -f -- "$temporary"' EXIT
printf '%s' '${encoded}' | base64 -d > "$temporary"
mv -fT -- "$temporary" "$file"`));
    },
    list(path = '.') {
      return entries(path, 1);
    },
    tree(path = '.', depth = 3) {
      if (!Number.isInteger(depth) || depth < 1 || depth > 5) throw new RangeError('Глубина дерева от 1 до 5.');
      return entries(path, depth);
    },
  };
}
