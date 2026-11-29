// 仅开发机器保留的仓库代理指令；不误判应用运行时为用户项目读写这些文件的功能。
export function isLocalInstructionPath(path) {
  return /(?:^|[/\\])(?:sub)?agents\.md$/iu.test(path);
}
