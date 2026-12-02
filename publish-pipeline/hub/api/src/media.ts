export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export interface SniffedImage {
  mediaType: string;
  extensions: string[];
}

/** 按文件头识别受支持的图片格式；SVG 等可执行脚本的格式一律不支持。 */
export function sniffImage(bytes: Buffer): SniffedImage | null {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return { mediaType: 'image/png', extensions: ['png'] };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mediaType: 'image/jpeg', extensions: ['jpg', 'jpeg'] };
  }
  if (bytes.length >= 6) {
    const header = bytes.subarray(0, 6).toString('ascii');
    if (header === 'GIF87a' || header === 'GIF89a') return { mediaType: 'image/gif', extensions: ['gif'] };
  }
  if (bytes.length >= 12
    && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mediaType: 'image/webp', extensions: ['webp'] };
  }
  return null;
}

export type ServerBasicGate = {
  schema_version: 1;
  mode: 'server-basic';
  status: 'PASS';
  publish_eligibility: 'NOT_EVALUATED';
  content_sha256: string;
  summary: { total: number; passed: number; failed: number };
  checks: { rule_id: string; status: 'PASS'; severity: 'BLOCKER'; message: string }[];
  validated_at: string;
};

/** 图片只做服务端基础技术检查（格式／大小／非空），不评估发布资格，也不经过执行电脑。 */
export function imageBasicGate(mediaType: string, contentSha256: string): ServerBasicGate {
  const checks: ServerBasicGate['checks'] = [
    { rule_id: 'image.format.supported', status: 'PASS', severity: 'BLOCKER', message: `图片格式受支持（${mediaType}）` },
    { rule_id: 'image.size.within-limit', status: 'PASS', severity: 'BLOCKER', message: '图片大小不超过 5 MiB' },
    { rule_id: 'image.content.non-empty', status: 'PASS', severity: 'BLOCKER', message: '图片内容非空' },
  ];
  return {
    schema_version: 1,
    mode: 'server-basic',
    status: 'PASS',
    publish_eligibility: 'NOT_EVALUATED',
    content_sha256: contentSha256,
    summary: { total: checks.length, passed: checks.length, failed: 0 },
    checks,
    validated_at: new Date().toISOString(),
  };
}