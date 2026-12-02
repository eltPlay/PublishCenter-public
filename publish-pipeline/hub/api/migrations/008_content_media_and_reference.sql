-- 008: 阶段 C 第二轮 —— DOCX／图片媒体资产、旧文件只读索引、资产彻底删除支持
-- 边界：不开放真实发布、草稿保存或生产切换；旧文件索引只登记元数据，不复制、不修改原件。

ALTER TABLE content_assets DROP CONSTRAINT content_assets_asset_type_check;
ALTER TABLE content_assets
  ADD CONSTRAINT content_assets_asset_type_check CHECK (asset_type IN ('DOCUMENT', 'ARTICLE', 'IMAGE'));

ALTER TABLE content_assets
  ADD COLUMN reuse_mode text NOT NULL DEFAULT 'STORED',
  ADD COLUMN source_path text,
  ADD COLUMN source_size bigint,
  ADD COLUMN source_mtime timestamptz;

ALTER TABLE content_assets
  ADD CONSTRAINT content_assets_reuse_mode_check CHECK (reuse_mode IN ('STORED', 'REFERENCE')),
  ADD CONSTRAINT content_assets_reference_path_check CHECK ((reuse_mode = 'REFERENCE') = (source_path IS NOT NULL));

CREATE UNIQUE INDEX content_assets_reference_path_idx
  ON content_assets (tenant_id, source_path) WHERE source_path IS NOT NULL;

ALTER TABLE content_revisions
  ADD COLUMN content_bytes bytea,
  ADD COLUMN byte_size integer;