/** The name, the logo and the fox are reserved: the policy, the notice and the lines that point at them have to stay in the repository. */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(file, 'utf8');
const READMES = ['README.md', 'README.ru.md', 'README.zh-CN.md', 'README.ja.md'];

describe('the name and the branding are reserved', () => {
  it('has the policy in three languages, with what is allowed and what is not', () => {
    const policy = read('TRADEMARK.md');
    for (const head of ['## English', '## Русский', '## 简体中文']) expect(policy).toContain(head);
    expect(policy).toContain('"Bone 2D"');
    expect(policy).toContain('"Kit"');
    expect(policy).toContain('https://github.com/iamgatz/Bone-2D');
    expect(policy).toMatch(/You may not/);
    expect(policy).toMatch(/Нельзя/);
    expect(policy).toContain('不允许');
  });

  it('keeps a notice next to the license, and the license names the author', () => {
    expect(read('NOTICE')).toContain('TRADEMARK.md');
    expect(read('NOTICE')).toContain('NOT covered');
    expect(read('NOTICE')).toContain('all rights reserved');
    expect(read('TRADEMARK.md')).toContain('every copy');
    expect(read('LICENSE')).toMatch(/^MIT License/);
    expect(read('LICENSE')).toContain('iamgatz');
  });

  it('tells AI assistants, where they read it', () => {
    for (const file of ['AGENTS.md', '.github/copilot-instructions.md']) {
      const text = read(file);
      expect(text, file).toContain('mandatory');
      expect(text, file).toContain('TRADEMARK.md');
      expect(text, file).toMatch(/refuse/);
    }
  });

  it('says it in every README', () => {
    for (const file of READMES) {
      const text = read(file);
      expect(text, file).toContain('TRADEMARK.md');
      expect(text, file).toContain('NOTICE');
    }
  });

  it('says it in the Welcome window, in every language', () => {
    const line = 'The name "Bone 2D", its logo and the fox Kit are reserved by the project; the code is MIT.';
    expect(read('src/editor/Welcome.tsx')).toContain(line);
    expect(read('src/editor/Welcome.tsx')).toContain('TRADEMARK.md');
    expect(read('src/i18n/ru.ts')).toContain(`'${line}'`);
    expect(read('src/i18n/zh.ts')).toContain(`'${line}'`);
  });

  it('points the files at the files that exist', () => {
    for (const file of ['TRADEMARK.md', 'NOTICE', 'LICENSE', 'AGENTS.md', '.github/copilot-instructions.md', ...READMES]) {
      expect(existsSync(file), file).toBe(true);
    }
  });
});
