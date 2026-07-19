if(NOT DEFINED LUMEN_EXECUTABLE)
    message(FATAL_ERROR "LUMEN_EXECUTABLE was not provided")
endif()

if(NOT DEFINED LUMEN_INPUT_FILE)
    message(FATAL_ERROR "LUMEN_INPUT_FILE was not provided")
endif()

execute_process(
    COMMAND "${LUMEN_EXECUTABLE}"
    INPUT_FILE "${LUMEN_INPUT_FILE}"
    OUTPUT_VARIABLE lumen_output
    ERROR_VARIABLE lumen_error
    RESULT_VARIABLE lumen_result
    TIMEOUT 10)

if(NOT "${lumen_result}" STREQUAL "0")
    message(FATAL_ERROR
        "lumen exited with ${lumen_result}\n"
        "stdout:\n${lumen_output}\n"
        "stderr:\n${lumen_error}")
endif()

if(NOT lumen_output MATCHES "LumenSight  PROJECT CLI")
    message(FATAL_ERROR
        "lumen did not render its dashboard\n"
        "stdout:\n${lumen_output}\n"
        "stderr:\n${lumen_error}")
endif()

if(NOT lumen_output MATCHES "\\[1\\] Open Editor"
        OR NOT lumen_output MATCHES "\\[6\\] Guide"
        OR NOT lumen_output MATCHES "\\[7\\] Build & Update"
        OR NOT lumen_output MATCHES "Selection \\[1-9\\]:")
    message(FATAL_ERROR
        "lumen did not render the numbered plain-terminal selector\n"
        "stdout:\n${lumen_output}\n"
        "stderr:\n${lumen_error}")
endif()

if(NOT lumen_output MATCHES "Goodbye\\.")
    message(FATAL_ERROR
        "lumen did not acknowledge a clean exit\n"
        "stdout:\n${lumen_output}\n"
        "stderr:\n${lumen_error}")
endif()

if(NOT lumen_output MATCHES "That selection is not available")
    message(FATAL_ERROR
        "lumen did not explain and recover from invalid plain input\n"
        "stdout:\n${lumen_output}\n"
        "stderr:\n${lumen_error}")
endif()
