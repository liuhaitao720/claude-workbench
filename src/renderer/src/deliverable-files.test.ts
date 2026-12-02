import { describe, expect, it } from 'vitest'
import { isDeliverableFile } from '../../shared/deliverable-files'

describe('交付物白名单（isDeliverableFile）', () => {
  it('保留设计类文档（posix / Windows 路径通用）', () => {
    for (const p of [
      '/p/docs/设计_Token治理方案_v2.md',
      'D:\\proj\\docs\\design.md',
      '/p/design/preview.html',
      '/p/out/report.pdf',
      '/p/out/mockup.png',
      '/p/out/logo.svg',
      '/p/docs/notes.txt',
      '/p/specs/slides.pptx'
    ]) {
      expect(isDeliverableFile(p), p).toBe(true)
    }
  })

  it('保留打包/归档与安装包；多后缀按最后一段判定', () => {
    for (const p of [
      '/p/dist/app.zip',
      '/p/dist/app.tar.gz',
      '/p/dist/app.7z',
      '/p/dist/app.deb',
      '/p/dist/app.dmg',
      '/p/dist/App.AppImage',
      'D:\\proj\\dist\\setup.exe'
    ]) {
      expect(isDeliverableFile(p), p).toBe(true)
    }
  })

  it('排除源码、辅助脚本、配置与清单文件', () => {
    for (const p of [
      '/p/src/main.ts',
      'D:\\proj\\src\\App.tsx',
      '/p/src/index.js',
      '/p/tools/build.sh',
      '/p/tools/run.py',
      '/p/src/style.css',
      '/p/package.json',
      '/p/.cwb/deliverables.json',
      '/p/.env',
      '/p/.gitignore',
      '/p/Makefile',
      '/p/config.yaml',
      '/p/src/main.go'
    ]) {
      expect(isDeliverableFile(p), p).toBe(false)
    }
  })

  it('排除伪交付的代理辅助文档与空路径', () => {
    expect(isDeliverableFile('/p/CLAUDE.md')).toBe(false)
    expect(isDeliverableFile('/p/CODEBUDDY.md')).toBe(false)
    expect(isDeliverableFile('/p/AGENTS.md')).toBe(false)
    expect(isDeliverableFile('')).toBe(false)
  })
})
