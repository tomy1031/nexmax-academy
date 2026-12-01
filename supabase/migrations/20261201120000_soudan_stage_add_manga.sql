-- 「報連相：相談」の DB行に、まんが「一人で 悩まない！ チームで 作る アプリ」（manga soudan_manga）を 足す
--
-- ## なぜ 要るか
-- tomy さんの 依頼（2026-12-01）「こちらの内容に合わせて…漫画を作ってください」「「相談のしかた」の前に
-- 入れるようにしてください」。git の `content/stages/soudan.json` では 先頭（soudan_lecture の 前）に
-- 足した。合流の きまりは「同一IDなら DBが 勝つ」（設計07 §11.1）。この ステージは DB行を 持つ
-- （20261117120000_soudan_stage_add_renshu.sql ほか）ので、git の `contents` を 変えただけでは
-- 学習者に 出ない。
--
-- ## 関門に しない（gates: false）
-- 同日の tomy さんの 選択「まんがは関門にしない」。読まなくても「相談の しかた」から 始められる。
--
-- ## 足すだけ（ほかの 要素と 並びには 触らない）
-- soudan_lecture の 直前に 入れる。soudan_lecture が 無い（先生が 外した）ときは 先頭に 足す。
-- soudan_manga が もう 入って いる ときは 何も しない（2回 流しても 同じ）。
--
-- ## いま 流して 安全か（移行SQLの 決まり: いま動いているコードを壊さない）
-- 教材の 形（schema.ts）は 変えて いない。本番に 出るまでの あいだは、いまの 本番の コードが
-- 教材の 台帳（git-contents.generated.ts）に soudan_manga を 知らないので、参照切れとして
-- 外す だけ（落ちない・ほかの 教材は そのまま）。ステージの ページは ビルド時に 作る ので、
-- STG・本番は 次の デプロイで 変わる。

update studio_contents
set
  data = data || jsonb_build_object(
    'contents', (
      case
        when exists (
          select 1
          from jsonb_array_elements(data->'contents') as t(item)
          where item->>'ref' = 'soudan_lecture'
        )
          then (
            select jsonb_agg(entry order by position, sub)
            from (
              select item as entry, position, 1 as sub
              from jsonb_array_elements(data->'contents') with ordinality as t(item, position)
              union all
              select jsonb_build_object('ref', 'soudan_manga', 'type', 'manga', 'gates', false), position, 0 as sub
              from jsonb_array_elements(data->'contents') with ordinality as t(item, position)
              where item->>'ref' = 'soudan_lecture'
            ) as merged
          )
        else jsonb_build_array(jsonb_build_object('ref', 'soudan_manga', 'type', 'manga', 'gates', false)) || (data->'contents')
      end
    )
  ),
  updated_at = now()
where id = 'soudan'
  and kind = 'stage'
  and jsonb_typeof(data->'contents') = 'array'
  and not exists (
    select 1
    from jsonb_array_elements(data->'contents') as t(item)
    where item->>'ref' = 'soudan_manga'
  );
