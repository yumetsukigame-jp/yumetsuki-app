This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.

## パスワード再設定メールの配信設定

パスワード再設定メールは `sendPasswordResetLink` Cloud Function から送信します。
この Function がサーバー側で Firebase Authentication の再設定リンクを生成し、
Resend を使ってメールを配信します。

1. Resend のダッシュボードで `yumetsuki.jp` ドメインを認証（DNSレコード設定）します。
2. プロジェクトのルートディレクトリで、次のコマンドを順に実行します（値はプロンプトで入力）。

```bash
firebase functions:secrets:set RESEND_API_KEY
firebase functions:secrets:set RESEND_FROM_EMAIL
```

3. `RESEND_API_KEY` には `re_` で始まる Resend の API キーを入力します。
4. `RESEND_FROM_EMAIL` には、手順 1 で認証したドメインの送信元アドレス（例: `no-reply@yumetsuki.jp`）を入力します。
5. 両方を設定した後、次のコマンドで Function をデプロイします。

```bash
firebase deploy --only functions
```

6. Firebase Console の **Authentication** → **Settings** → **Authorized domains** で、
パスワード再設定後の遷移先に使うドメインを許可します。
7. 設定後の疎通確認には `sendTestResendEmail` Cloud Function（管理者のみ呼び出し可能）を利用し、
任意の宛先にテストメールを送信して受信を確認できます。

## Quest 追加サイコロ（バックエンド契約）

- `rules.maxTurns` は通常分の上限（1〜99）。任意の `rules.extraTurns` は追加分の上限（0〜99、未設定は0）。使用上限は `questTurnLimit(rules)` の合計で、通常の自動配布は引き続き `maxTurns` まで。
- `adminReleaseQuestDice` の任意の `kind` は `normal`（省略時）または `extra`。追加分は全配布方式で管理者が配布でき、`expectedTotal` は `extraReleased` と照合する。通常分の制限・既存のレシートID/指紋は変更しない。
- `grantQuest.kind` は `normal | extra | rescue`。追加分の個別付与は、未受領の全体配布分も含めて各プレイ枠の上限を確認する。救済は独立したまま。
- 開催の `extraReleased`、各プレイヤーの `extraGranted`（追加分の受領済み合計）・`extraBulkGranted`（全体配布からの受領済み数）は任意フィールド、未設定は0。最大3枠でそれぞれ独立して受領する。
- `getQuest.dueDice` は受領可能な通常分と追加分の合計。`dueExtraDice` はその追加分のみで、クライアントは差分から通常分を判別できる。初期化済みの通常読み取りは書き込みせず、`actQuest` の `sync` / `roll` で全体配布の追加分を受領する。
- 使用可能数は `normalGranted + (extraGranted ?? 0)`、かつ合計上限以内。終了日時・終点・確定結果は延長しない。予測は付与済み/受領可能な追加分だけを含み、通常シミュレーションは基本回数のまま。完走集計は `used >= maxTurns`。
- 公開済み・アーカイブ済みの既存開催に設定やデータ移行は自動適用しない。確認: `npm --prefix functions run build && node --test functions/test/quest.test.cjs functions/test/quest-present-admin.test.cjs`。
