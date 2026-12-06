// Windows 下不弹控制台窗口（GUI 程序）
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    checkdeck_lib::run()
}
