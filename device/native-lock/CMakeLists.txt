cmake_minimum_required(VERSION 3.16)
project(weft_native_lock LANGUAGES CXX)

find_package(Qt6 REQUIRED COMPONENTS Core)
add_executable(weft-native-lock main.cpp publish.cpp)
target_compile_features(weft-native-lock PRIVATE cxx_std_17)
target_link_libraries(weft-native-lock PRIVATE Qt6::Core)
install(TARGETS weft-native-lock RUNTIME DESTINATION bin)
