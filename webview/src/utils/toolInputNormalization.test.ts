import { describe, expect, it } from 'vitest';
import { normalizeToolInput } from './toolInputNormalization';

describe('normalizeToolInput (agy PascalCase & canonical shapes)', () => {
  it('omits start_line and end_line when StartLine and EndLine are null or absent', () => {
    const normalized = normalizeToolInput('read_file', { Path: '/proj/README', StartLine: null, EndLine: null });
    expect(normalized).toEqual({ Path: '/proj/README', file_path: '/proj/README' });
    expect(normalized).not.toHaveProperty('start_line');
    expect(normalized).not.toHaveProperty('end_line');
  });

  it('defaults start_line to 1 when only EndLine is given on view_file', () => {
    const normalized = normalizeToolInput('view_file', { AbsolutePath: '/proj/script', EndLine: 15 });
    expect(normalized).toMatchObject({ file_path: '/proj/script', start_line: 1, end_line: 15 });
    expect(normalized).not.toHaveProperty('EndLine');
  });

  it('does not inject undefined url or new_string properties when optional fields are missing', () => {
    const readUrl = normalizeToolInput('read_url_content', {});
    expect(readUrl).toEqual({});
    expect(readUrl).not.toHaveProperty('url');

    const write = normalizeToolInput('write_file', { Path: '/proj/a.txt' });
    expect(write).toEqual({ Path: '/proj/a.txt', file_path: '/proj/a.txt' });
    expect(write).not.toHaveProperty('new_string');
  });

  it('normalizes write_to_file Overwrite/Append flags without dropping canonical precedence', () => {
    const normalized = normalizeToolInput('write_to_file', {
      TargetFile: '/proj/out.txt',
      CodeContent: 'hello',
      Append: true,
    });
    expect(normalized).toMatchObject({
      file_path: '/proj/out.txt',
      new_string: 'hello',
      append: true,
    });
  });

  it('normalizes multi_replace_file_content ReplacementChunks into edits[] and first chunk fields', () => {
    const normalized = normalizeToolInput('multi_replace_file_content', {
      TargetFile: '/proj/a.ts',
      ReplacementChunks: [
        { TargetContent: 'old1', ReplacementContent: 'new1', AllowMultiple: true },
        { TargetContent: 'old2', ReplacementContent: 'new2' },
      ],
    });
    expect(normalized).toMatchObject({
      file_path: '/proj/a.ts',
      old_string: 'old1',
      new_string: 'new1',
      edits: [
        { old_string: 'old1', new_string: 'new1', replace_all: true },
        { old_string: 'old2', new_string: 'new2', replace_all: undefined },
      ],
    });
  });

  it('normalizes grep_search, find_by_name, list_dir, and search_web', () => {
    expect(normalizeToolInput('grep_search', { Query: 'needle', SearchDirectory: '/proj/src' })).toMatchObject({
      pattern: 'needle',
      path: '/proj/src',
    });
    expect(normalizeToolInput('find_by_name', { Pattern: '*.ts', SearchPath: '/proj' })).toMatchObject({
      pattern: '*.ts',
      path: '/proj',
    });
    expect(normalizeToolInput('list_dir', { DirectoryPath: '/proj/docs' })).toMatchObject({
      path: '/proj/docs',
    });
    expect(normalizeToolInput('search_web', { Query: 'vitest' })).toMatchObject({
      pattern: 'vitest',
    });
  });
});
