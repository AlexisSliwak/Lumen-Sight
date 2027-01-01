# MSI costs files before removing the previous product. An older private
# runtime must still be copied when an operator switches channels.
set(CPACK_WIX_PROPERTY_REINSTALLMODE "amus")
# /norestart only covers the computer. Detect locked files without asking
# Restart Manager to close another application on the operator's behalf.
set(CPACK_WIX_PROPERTY_MSIRESTARTMANAGERCONTROL "DisableShutdown")
# CMake 3.30+ keeps the Candle template separately from the WiX 4 one.
if(CMAKE_VERSION VERSION_LESS 3.30)
    file(READ "${CMAKE_ROOT}/Modules/Internal/CPack/WIX.template.in" wix)
else()
    file(READ "${CMAKE_ROOT}/Modules/Internal/CPack/WIX-v3/WIX.template.in" wix)
endif()
string(REGEX REPLACE "AllowSameVersionUpgrades=\"yes\"[ \r\n]+DowngradeErrorMessage=\"[^\"]+\""
    "AllowDowngrades=\"yes\"" wix "${wix}")
if(NOT wix MATCHES "AllowDowngrades=" OR NOT wix MATCHES "afterInstallInitialize")
    message(FATAL_ERROR "Review the new WiX template's channel-switch handling.")
endif()
set(CPACK_WIX_TEMPLATE "${CMAKE_CURRENT_BINARY_DIR}/packaging/wix.template.in")
file(WRITE "${CPACK_WIX_TEMPLATE}" "${wix}")
