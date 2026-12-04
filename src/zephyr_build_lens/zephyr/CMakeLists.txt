# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

# The module can run without an editor. Its immutable runtime survives VSIX upgrades.
set_property(GLOBAL PROPERTY build_lens_module_dir "${CMAKE_CURRENT_LIST_DIR}/..")
set(CMAKE_EXPORT_COMPILE_COMMANDS ON CACHE BOOL "Export build commands for Build Lens" FORCE)

# Modules are visited before Zephyr has created its final ELF target. The deferred
# function runs at the end of the application directory, where that target is known.
function(build_lens_attach)
  get_property(module_dir GLOBAL PROPERTY build_lens_module_dir)
  if(NOT TARGET zephyr_interface OR NOT TARGET "${logical_target_for_zephyr_elf}")
    message(FATAL_ERROR "Build Lens: unsupported Zephyr final ELF target layout")
  endif()

  file(READ "${module_dir}/settings.json" settings)
  string(JSON python GET "${settings}" python)
  set(driver "${module_dir}/core/zephyr_build_lens/build_integration.py")
  add_custom_target(build_lens_inputs
    COMMAND "${python}" "${driver}" capture --build-dir "${CMAKE_BINARY_DIR}"
    VERBATIM
  )
  # Interface dependencies are followed transitively before dependent compilation.
  add_dependencies(zephyr_interface build_lens_inputs)
  add_dependencies("${logical_target_for_zephyr_elf}" build_lens_inputs)
  # A custom ALL target also runs when no source needs recompilation. Its command
  # can reuse an unchanged snapshot, while a POST_BUILD-only hook would be skipped.
  add_custom_target(build_lens_snapshot ALL
    COMMAND "${python}" "${driver}" snapshot --build-dir "${CMAKE_BINARY_DIR}"
    DEPENDS "${logical_target_for_zephyr_elf}"
    VERBATIM
    USES_TERMINAL
  )
endfunction()

cmake_language(DEFER DIRECTORY "${CMAKE_SOURCE_DIR}" CALL build_lens_attach)
