# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Read linked initializers using DWARF types; never evaluate source expressions."""

import bisect
import io
import math
import struct
from collections import Counter
from pathlib import Path

from elftools.elf.elffile import ELFFile


def attribute_owner(die, key):
    if key in die.attributes:
        return die
    for origin in ("DW_AT_specification", "DW_AT_abstract_origin"):
        if origin in die.attributes:
            owner = attribute_owner(die.get_DIE_from_attribute(origin), key)
            if owner:
                return owner
    return None


def attr(die, key, default=None):
    owner = attribute_owner(die, key)
    value = owner.attributes[key] if owner else None
    return value.value if value else default


def text_attr(die, key, default=""):
    value = attr(die, key, default)
    return value.decode(errors="replace") if isinstance(value, bytes) else value


# ELF supplies linked addresses/bytes; DWARF supplies field layout and C types.
# Keep those sources of evidence separate from source-level macro preprocessing.
class Image:
    """Own the open ELF and expose a bounded, explicit object graph."""

    def __init__(self, path):
        self.stream = io.BytesIO(Path(path).read_bytes())
        self.elf = ELFFile(self.stream)
        if not self.elf.has_dwarf_info():
            self.close()
            raise ValueError("ELF has no DWARF; rebuild with debug information")
        self.dwarf = self.elf.get_dwarf_info()
        self.sections = [
            (s["sh_addr"], s["sh_size"], None if s["sh_type"] == "SHT_NOBITS" else s.data())
            for s in self.elf.iter_sections()
            if s["sh_flags"] & 2
        ]
        table = self.elf.get_section_by_name(".symtab")
        if table is None:
            self.close()
            raise ValueError("ELF has no symbol table")
        self.symbols = [
            s
            for s in table.iter_symbols()
            if s.name
            and (
                s["st_info"]["type"] in ("STT_OBJECT", "STT_FUNC")
                or (s["st_info"]["type"] == "STT_NOTYPE" and s["st_size"] > 0)
            )
            and s["st_shndx"] != "SHN_UNDEF"
        ]
        self.symbols.sort(key=lambda s: s["st_value"])
        self.addresses = [s["st_value"] for s in self.symbols]
        self.by_name = {s.name: s for s in self.symbols}
        self.ambiguous_names = {
            name for name, count in Counter(s.name for s in self.symbols).items() if count > 1
        }
        self.variables = {}
        self.functions = {}
        self.objects = {}
        self.pending = []
        for cu in self.dwarf.iter_CUs():
            for die in cu.iter_DIEs():
                name = text_attr(die, "DW_AT_name")
                if (
                    die.tag == "DW_TAG_variable"
                    and name in self.by_name
                    and name not in self.ambiguous_names
                ):
                    location = attr(die, "DW_AT_location", [])
                    # DW_OP_addr is accepted; location lists/expressions stay unresolved.
                    if isinstance(location, list) and location and location[0] == 3:
                        addr = int.from_bytes(bytes(location[1:]), self.byteorder)
                        if addr == self.by_name[name]["st_value"]:
                            # Weak pass1 declarations can retain the final address
                            # but an obsolete array length. Prefer the layout that
                            # agrees with the linked symbol, independent of CU order.
                            previous = self.variables.get(name)
                            def rank(candidate):
                                return (
                                    self.size(self.type_of(candidate)) == self.by_name[name]["st_size"],
                                    not attr(candidate, "DW_AT_declaration", False),
                                )
                            if previous is None or rank(die) > rank(previous):
                                self.variables[name] = die
                elif die.tag == "DW_TAG_subprogram" and name in self.by_name:
                    if "DW_AT_low_pc" in die.attributes:
                        self.functions[name] = die

    @property
    def byteorder(self):
        return "little" if self.elf.little_endian else "big"

    def close(self):
        self.stream.close()

    # DWARF line-table indexes differ between versions 4 and 5. Combine declaration
    # file/directory with the compilation directory before exposing a source location.
    def source(self, die):
        die = attribute_owner(die, "DW_AT_decl_file") or die
        index = attr(die, "DW_AT_decl_file")
        line = attr(die, "DW_AT_decl_line")
        program = self.dwarf.line_program_for_CU(die.cu)
        if index is None or program is None:
            return None
        version = program.header.version
        entries = program.header.file_entry
        file_index = index if version >= 5 else index - 1
        if file_index < 0 or file_index >= len(entries):
            return None
        entry = entries[file_index]
        name = entry.name.decode(errors="replace")
        directory = text_attr(die.cu.get_top_DIE(), "DW_AT_comp_dir")
        dirs = program.header.include_directory
        dir_index = entry.dir_index if version >= 5 else entry.dir_index - 1
        if 0 <= dir_index < len(dirs) and (version >= 5 or entry.dir_index > 0):
            directory = str(Path(directory) / dirs[dir_index].decode(errors="replace"))
        return {"path": str((Path(directory) / name).resolve()), "line": line}

    def type_of(self, die):
        owner = attribute_owner(die, "DW_AT_type")
        return owner.get_DIE_from_attribute("DW_AT_type") if owner else None

    def unwrap(self, die):
        while die and die.tag in (
            "DW_TAG_const_type",
            "DW_TAG_volatile_type",
            "DW_TAG_typedef",
            "DW_TAG_restrict_type",
        ):
            die = self.type_of(die)
        return die

    def type_name(self, die):
        if die is None:
            return "void"
        name = text_attr(die, "DW_AT_name")
        if name:
            return name
        if die.tag == "DW_TAG_pointer_type":
            return self.type_name(self.type_of(die)) + " *"
        if die.tag in ("DW_TAG_const_type", "DW_TAG_volatile_type"):
            return die.tag[7:-5] + " " + self.type_name(self.type_of(die))
        return die.tag.removeprefix("DW_TAG_")

    def size(self, die):
        die = self.unwrap(die)
        if die is None:
            return 0
        size = attr(die, "DW_AT_byte_size")
        if size is not None:
            return size
        if die.tag == "DW_TAG_pointer_type":
            return self.elf.elfclass // 8
        if die.tag == "DW_TAG_array_type":
            count = self.array_count(die)
            return self.size(self.type_of(die)) * (count or 0)
        return self.size(self.type_of(die))

    def array_count(self, die):
        count = 1
        found = False
        for sub in die.iter_children():
            if sub.tag != "DW_TAG_subrange_type":
                continue
            found = True
            length = attr(sub, "DW_AT_count")
            if length is None:
                upper = attr(sub, "DW_AT_upper_bound")
                if upper is None or not isinstance(upper, int):
                    return None
                length = upper - attr(sub, "DW_AT_lower_bound", 0) + 1
            count *= length
        return count if found else None

    # Section addresses are target virtual addresses, not offsets into the ELF file.
    # NOBITS sections represent zero-initialized storage in the image, not live RAM.
    def read(self, address, size):
        for start, length, data in self.sections:
            if start <= address and address + size <= start + length:
                if data is None:
                    return bytes(size)
                return data[address - start : address - start + size]
        raise ValueError(f"address 0x{address:x} ({size} bytes) is outside ELF sections")

    def symbol_at(self, address):
        index = bisect.bisect_right(self.addresses, address) - 1
        if index < 0:
            return None
        symbol = self.symbols[index]
        if symbol["st_value"] <= address < symbol["st_value"] + max(symbol["st_size"], 1):
            return symbol
        # ARM function pointers may include the Thumb bit.
        if self.elf["e_machine"] == "EM_ARM":
            for symbol in self.symbols[max(0, index - 1) : index + 2]:
                if symbol["st_info"]["type"] == "STT_FUNC" and symbol["st_value"] | 1 == address:
                    return symbol
        return None

    # Resolve an address only when a linked symbol and available type evidence agree.
    # MMIO addresses, duplicate local names and incompatible aliases stay unresolved.
    # Queue referenced objects rather than recursively following arbitrary memory.
    def pointer(self, address, expected_type=None):
        result = {"kind": "pointer", "address": f"0x{address:x}"}
        if address == 0:
            result["null"] = True
            return result
        symbol = self.symbol_at(address)
        if symbol is None:
            result["unresolved"] = "No linked symbol; may be MMIO or an optimized object"
            return result
        if symbol.name in self.ambiguous_names:
            result.update(
                candidate_symbol=symbol.name,
                unresolved="Duplicate local symbol name; reference not resolved",
            )
            return result
        expected = self.unwrap(expected_type)
        target_die = self.variables.get(symbol.name)
        if expected is not None and target_die is not None:
            actual = self.unwrap(self.type_of(target_die))
            if actual is not None and actual.tag == "DW_TAG_array_type":
                actual = self.unwrap(self.type_of(actual))
            if actual is not None and (self.type_name(expected), self.size(expected)) != (
                self.type_name(actual),
                self.size(actual),
            ):
                result.update(
                    candidate_symbol=symbol.name,
                    unresolved="Address matches incompatible type; semantic reference unproven",
                )
                return result
        result.update(symbol=symbol.name, offset=address - symbol["st_value"])
        die = self.variables.get(symbol.name) or self.functions.get(symbol.name)
        if die:
            result["source"] = self.source(die)
        if symbol["st_info"]["type"] != "STT_FUNC":
            result["ref"] = symbol.name
            if symbol.name not in self.objects and symbol.name not in self.pending:
                self.pending.append(symbol.name)
        else:
            result["kind"] = "function"
        return result

    # Decode according to target endianness and DWARF member offsets, never host ctypes.
    # Qualifiers are unwrapped for layout while the original type name is retained.
    # Depth, array and unsupported-bitfield limits are explicit in the returned evidence.
    def decode(self, die, address, depth=0):
        original = die
        die = self.unwrap(die)
        typename = self.type_name(original)
        if die is None or depth > 16:
            return {"type": typename, "unresolved": "Missing type or recursion limit"}
        size = self.size(die)
        try:
            raw = self.read(address, size)
        except ValueError as error:
            return {"type": typename, "unresolved": str(error)}
        result = {"type": typename, "address": f"0x{address:x}", "size": size}
        tag = die.tag
        if tag in ("DW_TAG_structure_type", "DW_TAG_union_type"):
            fields = {}
            anonymous = 0
            for member in die.iter_children():
                if member.tag != "DW_TAG_member":
                    continue
                name = text_attr(member, "DW_AT_name")
                if not name:
                    # Keep every anonymous aggregate, including overlapping union views.
                    # Member order is stable across relinks; DWARF DIE offsets are not.
                    name = "<anonymous>" if anonymous == 0 else f"<anonymous:{anonymous}>"
                    anonymous += 1
                offset = attr(member, "DW_AT_data_member_location", 0)
                if "DW_AT_bit_size" in member.attributes or not isinstance(offset, int):
                    fields[name] = {"unresolved": "Bitfield or nonconstant member location"}
                else:
                    fields[name] = self.decode(self.type_of(member), address + offset, depth + 1)
            result.update(kind="union" if tag == "DW_TAG_union_type" else "struct", fields=fields)
            if tag == "DW_TAG_union_type":
                result["interpretation"] = "All overlapping views; active member is not inferred"
        elif tag == "DW_TAG_pointer_type":
            result["storage_address"] = result["address"]
            result.update(self.pointer(int.from_bytes(raw, self.byteorder), self.type_of(die)))
        elif tag == "DW_TAG_array_type":
            count = self.array_count(die)
            element = self.type_of(die)
            result.update(kind="array", count=count)
            result["items"] = [
                self.decode(element, address + i * self.size(element), depth + 1)
                for i in range(min(count or 0, 256))
            ]
            if count is None or count > 256:
                result["unresolved"] = "Unknown length or array truncated to 256 elements"
        elif tag in ("DW_TAG_base_type", "DW_TAG_enumeration_type"):
            encoding = attr(die, "DW_AT_encoding")
            if encoding is None and self.type_of(die):
                encoding = attr(self.unwrap(self.type_of(die)), "DW_AT_encoding")
            value = int.from_bytes(raw, self.byteorder, signed=encoding in (5, 6))
            if encoding == 4 and size in (4, 8):
                value = struct.unpack(
                    ("<" if self.elf.little_endian else ">") + ("f" if size == 4 else "d"), raw
                )[0]
                # JSON has no nonfinite numeric literals. Preserve their class as
                # text; type and raw bytes retain the target's exact representation.
                if not math.isfinite(value):
                    value = str(value)
            result.update(kind="scalar", value=value, raw=raw.hex())
            if tag == "DW_TAG_enumeration_type":
                result["enumerators"] = [
                    text_attr(child, "DW_AT_name")
                    for child in die.iter_children()
                    if child.tag == "DW_TAG_enumerator"
                    and attr(child, "DW_AT_const_value") == value
                ]
        else:
            result.update(unresolved=f"Unsupported DWARF type: {tag}", raw=raw[:256].hex())
        return result

    def object(self, name):
        symbol = self.by_name[name]
        die = self.variables.get(name)
        result = {"symbol": name, "address": f"0x{symbol['st_value']:x}", "size": symbol["st_size"]}
        if die:
            dtype = self.type_of(die)
            layout = self.unwrap(dtype)
            if layout is not None and layout.tag == "DW_TAG_array_type" and (
                self.size(dtype) != symbol["st_size"]
            ):
                value = {"type": self.type_name(dtype),
                         "unresolved": "DWARF array size differs from linked symbol size"}
            else:
                value = self.decode(dtype, symbol["st_value"])
            result.update(source=self.source(die), value=value)
        else:
            result["unresolved"] = "No address-bearing DWARF variable matches this linked symbol"
        return result

    # Start from typed Zephyr device symbols, then follow reachable object references.
    # Mark a name before decoding it to terminate cycles. Unvisited pending objects at
    # the safety limit are returned explicitly rather than silently discarded.
    def extract(self):
        devices = []
        for symbol in self.symbols:
            if symbol.name.startswith("__device_") and symbol.name in self.variables:
                die = self.variables[symbol.name]
                dtype = self.unwrap(self.type_of(die))
                if dtype and text_attr(dtype, "DW_AT_name") == "device":
                    devices.append(symbol.name)
                    self.pending.append(symbol.name)
        while self.pending and len(self.objects) < 4096:
            name = self.pending.pop(0)
            if name not in self.objects:
                # Mark before decoding to break cycles through parent/device pointers.
                self.objects[name] = {}
                self.objects[name] = self.object(name)
        return {"devices": devices, "objects": self.objects, "unresolved_objects": self.pending}
