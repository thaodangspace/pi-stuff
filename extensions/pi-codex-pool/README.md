# pi-codex-pool

Nhiều account ChatGPT (Codex) sau **một** provider `openai-codex` của pi: xoay account
theo từng request, failover trong cùng request khi account hiện tại bị rate/usage limit,
và tự gửi lại prompt khi cả pool bị giới hạn.

pi chỉ giữ 1 credential cho mỗi provider trong `auth.json`, nên không tự chuyển account
được. Extension này thay provider `openai-codex` bằng một provider đọc account từ pool
riêng, resolve auth ở **mỗi request** (pi gọi `getAuth` trước mỗi lần gọi model).

## Cài đặt

Source nằm trong repo này (`extensions/pi-codex-pool/`), `setup.sh` symlink nó vào
`~/.pi/agent/extensions/pi-codex-pool` nên pi tự load và sửa ở đây là live sau `/reload`.
Kiểm tra:

```bash
pi --list-models | grep openai-codex
```

Lần đầu chạy, credential `openai-codex` đang có trong `auth.json` được **nhập vào pool**
rồi **gỡ khỏi `auth.json`** (pool là nguồn sự thật duy nhất). Các provider khác trong
`auth.json` không bị đụng tới.

## Commands

| Lệnh | Việc |
|---|---|
| `/codex` | Menu + trạng thái (ở chế độ không tương tác: chỉ in trạng thái) |
| `/codex list` | Danh sách account, account đang dùng, cooldown, token |
| `/codex add` | Đăng nhập thêm account ChatGPT (browser flow của Codex, có fallback dán code) |
| `/codex use <n\|email>` | Chọn account (refresh token nếu cần) |
| `/codex next` | Xoay vòng account |
| `/codex remove <n\|email>` | Xoá account khỏi pool |
| `/codex auto on\|off` | Bật/tắt tự xoay + failover |
| `/codex resend on\|off` | Bật/tắt tự gửi lại prompt |
| `/codex refresh [n\|all]` | Refresh access token |
| `/codex reset [n]` | Xoá cooldown (khi nghi ngờ limit bị đánh dấu sai) |

Thêm account: `/codex add` (khuyến nghị) — hoặc `/login openai-codex` rồi `/codex list`,
credential mới cũng được nhập vào pool ở lần khởi động session kế tiếp.

**Khoá account trong pool** là `chatgpt_account_user_id` (`user-…__<account id>`), fallback
`chatgpt_account_id`. Nhiều login có thể **chung** một `chatgpt_account_id` (cùng team
workspace) trong khi quota tính theo user — nếu key theo `chatgpt_account_id` thì account
mới sẽ ghi đè account cũ. Khi upsert, entry cũ (key legacy) được đổi sang key mới tại chỗ.

## Hành vi

- **Sticky account**: account đang active được ưu tiên; nếu nó bị cooldown thì chọn
  account healthy ít dùng gần nhất (LRU).
- **Failover trong 1 request**: nếu request lỗi **trước khi có content** với
  429 / 401 / 403 / usage-limit → retry bằng account kế tiếp, trong suốt với UI.
  Request failover dùng transport SSE (stateless) để không dính continuation state
  của account khác.
- **401/403**: refresh access token rồi retry **cùng account** trước, chỉ chuyển account
  khi refresh thất bại.
- **Cooldown**: usage limit → tới thời điểm reset (parse từ message "Try again in ~X min")
  hoặc 60 phút; rate limit → 90 giây; refresh token hỏng → 10 phút.
- **Auto-resend**: khi lỗi limit/auth thoát ra tới agent (ví dụ lỗi giữa stream), và còn
  account dùng được (hoặc account mở lại trong ≤ 5 phút) → gửi lại prompt cuối bằng
  account mới, tối đa 3 lần liên tiếp cho tới khi có response thành công.
- Footer có dòng trạng thái: `codex <email> (<plan>) · <N> acct` kèm `⏳` khi account
  đang bị giới hạn.

## Trạng thái lưu ở đâu

`~/.pi/agent/codex-pool.json` (mode 0600, ghi atomic). Chứa access/refresh token của
tất cả account — đừng commit hay chia sẻ.

Tuỳ chọn trong file: `autoSwitch`, `autoResend`, `maxAutoResends`, `maxResendWaitMs`,
`activeId`, `accounts[]`.

## Hạn chế đã biết

- **Auto-resend lặp message**: `pi.sendUserMessage` thêm một user message nữa vào session.
  Message assistant lỗi rỗng bị pi-ai bỏ khi build request, nên context gửi đi là
  `user: X, user: X` — model vẫn hiểu đúng nhưng transcript có dòng trùng.
- **Không thể retry giữa stream**: khi đã có content streamed rồi mới lỗi, extension
  không thể failover trong suốt; nó dựa vào auto-resend.
- **Logout**: `/logout openai-codex` không còn ý nghĩa (không có credential đơn lẻ trong
  `auth.json`). Dùng `/codex remove`.
- **Nhiều process pi** dùng chung pool file: ghi atomic + **merge account chưa biết trước
  khi ghi** (trừ account bị xoá có chủ đích) nên account thêm bởi process khác không bị
  mất; cooldown vẫn có thể bị process khác ghi đè (last-writer-wins) trong vài ms.
- **Announce switch** chỉ in khi thực sự đổi từ account này sang account khác; lần chọn
  đầu tiên (chưa có active) chỉ cập nhật footer.
- Provider bị override nên `provider.name`/models lấy từ `builtinProviders()` của pi-ai;
  nếu bản pi tương lai đổi shape `Provider`/`ProviderStreams` thì cần cập nhật extension.

## Debug & kiểm tra kiểu

```bash
PI_CODEX_POOL_DEBUG=1 pi -p "hi" --model openai-codex/gpt-6.2-sol   # trace -> /tmp/pi-codex-pool.log
npm install && npm run typecheck                                    # tsc --noEmit
```

`tsconfig.json` chỉ để typecheck (`devDependencies`: `@earendil-works/pi-ai`,
`-pi-coding-agent`, `typescript`, `@types/node` — pin theo bản pi đang dùng), không ảnh
hưởng runtime.
