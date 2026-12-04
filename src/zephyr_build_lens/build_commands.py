# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>

"""Read compilation database argv and dependency paths without starting a shell."""

import os
import re
import shlex
from pathlib import Path


def split_windows_command(command):
    """Decode C-runtime quoting, preserving Windows path separators and empty args."""
    args, index = [], 0
    while index < len(command):
        while index < len(command) and command[index] in " \t":
            index += 1
        if index == len(command):
            break
        value, quoted = [], False
        while index < len(command) and (quoted or command[index] not in " \t"):
            count = 0
            while index < len(command) and command[index] == "\\":
                count += 1
                index += 1
            if index < len(command) and command[index] == '"':
                value.extend("\\" * (count // 2))
                if count % 2:
                    value.append('"')
                elif quoted and index + 1 < len(command) and command[index + 1] == '"':
                    value.append('"')
                    index += 1
                else:
                    quoted = not quoted
                index += 1
            else:
                value.extend("\\" * count)
                if index < len(command) and (quoted or command[index] not in " \t"):
                    value.append(command[index])
                    index += 1
        if quoted:
            raise ValueError("Unterminated quote in compilation database command")
        args.append("".join(value))
    return args


# Prefer compile_commands arguments arrays; otherwise parse the host command syntax.
# Expand GCC response files with a recursion guard, preserving paths for input hashes.
# The result is argv, not a command string to be evaluated by a shell.
def compile_arguments(entry, windows=None, response_paths=None):
    """Prefer explicit argv; expand GCC response files before removing output options."""
    if windows is None:
        windows = os.name == "nt"
    argv = entry.get("arguments")
    if argv is None:
        command = entry.get("command", "")
        argv = split_windows_command(command) if windows else shlex.split(command)
    if not isinstance(argv, list) or not argv or any(not isinstance(arg, str) for arg in argv):
        raise ValueError("Compilation database needs a non-empty command or arguments array")

    def expand(arguments, stack=()):
        result = []
        for arg in arguments:
            if not arg.startswith("@"):
                result.append(arg)
                continue
            path = (Path(entry["directory"]) / arg[1:]).resolve()
            if path in stack or len(stack) >= 8:
                raise ValueError("Cyclic or deeply recursive compiler response file")
            if response_paths is not None:
                response_paths.add(str(path))
            # GCC @files use whitespace, quotes and backslash escaping on every host.
            text = path.read_text(encoding="utf-8-sig")
            result.extend(expand(shlex.split(text), (*stack, path)))
        return result

    return [argv[0], *expand(argv[1:])]


def compiler_name(executable):
    return executable.replace("\\", "/").rsplit("/", 1)[-1].lower().removesuffix(".exe")


def make_dependencies(text):
    """Split a Make depfile after its target, retaining drive letters and escaped spaces."""
    body = re.split(r":(?=\s|$)", text.replace("\\\n", " "), maxsplit=1)
    if len(body) != 2:
        raise ValueError("Cannot locate dependency target separator")
    words, current, index = [], [], 0
    text = body[1]
    while index < len(text):
        char = text[index]
        if char == "\\" and index + 1 < len(text) and text[index + 1] in " \t#\\:":
            index += 1
            current.append(text[index])
        elif char.isspace():
            if current:
                words.append("".join(current))
                current = []
        else:
            current.append(char)
        index += 1
    if current:
        words.append("".join(current))
    return [word.replace("$$", "$") for word in words]


def ninja_dependencies(line):
    """Decode literal Ninja escapes; leave variable-dependent paths outside coverage."""
    body = line.partition(": ")[2]
    words, current, unresolved, index = [], [], False, 0
    while index < len(body):
        char = body[index]
        if char == "$":
            index += 1
            if index < len(body) and body[index] in " $:":
                current.append(body[index])
            else:
                unresolved = True
        elif char.isspace():
            if current and not unresolved:
                words.append("".join(current))
            current, unresolved = [], False
        else:
            current.append(char)
        index += 1
    if current and not unresolved:
        words.append("".join(current))
    return [word for word in words[1:] if word not in ("|", "||")]
