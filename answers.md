# Trả lời bài tập Session 13 — Ex15: Cổng Phát Hành (Release Gate)

## 1. Trả lời chị Linh: "Dựa vào đâu mà bảo là ổn?"

Thay vì đánh giá cảm tính, dự án thiết lập **Cổng Phát Hành tự động** chạy bằng **một lệnh duy nhất**:

```bash
node scripts/release-gate.js
# hoặc: npm run release-gate
```

- Tài liệu thiết kế chi tiết từng phép kiểm (lý do, cách chạy, tiêu chí đạt): [`docs/release-gate.md`](docs/release-gate.md).
- Mã kiểm thử cổng phát hành: [`tests/release-gate.test.js`](tests/release-gate.test.js) và script điều phối [`scripts/release-gate.js`](scripts/release-gate.js).
- **Không đụng dữ liệu thật:** Mọi máy chủ kiểm thử đều dùng cổng ngẫu nhiên và CSDL SQLite tạm trong `os.tmpdir()` qua biến `DB_PATH`; script còn so sánh trạng thái `server/data.db` trước và sau khi chạy để chứng minh tệp thật hoàn toàn nguyên vẹn.

---

## 2. Bảng kết quả chạy cổng qua các mốc

| Mốc chạy | Nhánh / Commit | Gate 1 (Dữ liệu hỏng) | Gate 2 (Dữ liệu quá lớn) | Gate 3 (Múi giờ) | Gate 4 (Không mất dữ liệu) | Gate 5 (Hồi quy) | Cô lập `data.db` | Kết luận cổng | Bằng chứng |
|---|---|---|---|---|---|---|---|---|---|
| 1. Chạy lần đầu (mã gốc) | `main` (`1ce9744`) | **FAIL** | **FAIL** | PASS | PASS | PASS | PASS | **CHƯA CHO LÊN** | [`evidence/01-initial-gate-fail.txt`](evidence/01-initial-gate-fail.txt) |
| 2. Sau khi sửa lỗi trượt #1 | `main` (`0121e48`) | **PASS** | **FAIL** | PASS | PASS | PASS | PASS | **CHƯA CHO LÊN** | [`evidence/02-after-fix1-gate1-pass.txt`](evidence/02-after-fix1-gate1-pass.txt) |
| 3. Sau khi sửa lỗi trượt #2 | `main` (`f8d6743`) | **PASS** | **PASS** | PASS | PASS | PASS | PASS | **CHO LÊN (PASS)** | [`evidence/03-all-gates-pass.txt`](evidence/03-all-gates-pass.txt) |
| 4. Nhánh nháp cố tình làm hỏng | `draft/sabotage-cancel-delete` (`41535c7`) | PASS | PASS | PASS | **FAIL** | **FAIL** | PASS | **CHƯA CHO LÊN** | [`evidence/04-draft-branch-sabotage-fail.txt`](evidence/04-draft-branch-sabotage-fail.txt) |

---

## 3. Chi tiết các lỗi trượt và từng commit sửa riêng

| Lỗi trượt ban đầu | Nguyên nhân tìm được | Commit sửa | Cách sửa |
|---|---|---|---|
| **Gate 1:** Máy chủ tắt vì dữ liệu hỏng | `POST /api/bookings` nhận `roomId: [1]` vượt qua `Number([1]) === 1` rồi truyền thẳng mảng `[1]` vào `node:sqlite` gây `TypeError` không được bắt trong `async` handler -> **crash tiến trình máy chủ** (`fetch failed`). Ngoài ra `PATCH /api/bookings/:id/cancel` chấp nhận body `null` trả `200` thay vì `400`. | `0121e48` (`fix: prevent server crash on malformed payloads and non-object JSON`) | Bọc toàn bộ request handler bằng `try/catch`; thêm `isPlainObject()` và `parseRoomId()` chỉ nhận số nguyên dương hợp lệ trước khi gọi SQLite; trả `400` cho mọi JSON không phải object. |
| **Gate 2:** Dữ liệu quá lớn bị từ chối | `server/index.js` đọc toàn bộ stream request bằng `for await (const chunk of request) raw += chunk` không có giới hạn kích thước và không giới hạn độ dài `title`/`owner` -> payload 64 KB và `title` 201 ký tự đều được nhận và lưu với mã `201`. | `f8d6743` (`fix: reject oversized request bodies and overly long fields`) | Thêm `readBody()` giới hạn tối đa **16 KB** (vượt quá trả `413 Payload Too Large`), đồng thời giới hạn `title` ≤ 200 ký tự và `owner` ≤ 100 ký tự (vượt quá trả `400`). |

---

## 4. Chứng minh cổng bắt được lỗi trên nhánh nháp

- **Nhánh nháp:** `draft/sabotage-cancel-delete` (commit `41535c7`).
- **Thao tác cố tình làm hỏng:** Đổi câu lệnh hủy lịch trong `server/index.js` từ `UPDATE bookings SET status = 'cancelled' WHERE id = ?` thành `DELETE FROM bookings WHERE id = ?` (gây mất bản ghi lịch sử của người dùng).
- **Kết quả chạy `node scripts/release-gate.js`:** Cổng lập tức báo **TRƯỢT** ở **Gate 4** (`Cancel must not delete rows: 3 !== 4`) và **Gate 5**, kết luận `CHƯA CHO LÊN (FAIL)` với exit code `1`. Xem chi tiết tại [`evidence/04-draft-branch-sabotage-fail.txt`](evidence/04-draft-branch-sabotage-fail.txt).

---

## 5. Rủi ro còn lại và Quyết định phát hành

### Bảng rủi ro còn lại

| STT | Rủi ro còn lại | Mức độ | Tác động nếu đưa toàn công ty dùng ngay | Hướng giảm thiểu |
|---|---|---|---|---|
| 1 | **Không có đăng nhập & phân quyền** | Cao | Ai cũng xem, hủy hoặc đổi giờ lịch của người khác vì không có xác thực danh tính (mặc định `owner = Nam`). | Bổ sung đăng nhập nội bộ (SSO / tài khoản nhân viên) và kiểm tra quyền sở hữu ở backend trước khi mở toàn công ty. |
| 2 | **Chưa có giới hạn tần suất (Rate Limiting)** | Trung bình | Người dùng/script có thể gửi hàng nghìn request nhỏ liên tiếp gây spam lịch hoặc quá tải SQLite. | Thêm rate limit ở tầng reverse proxy (Nginx/Caddy) hoặc middleware ứng dụng. |
| 3 | **SQLite đơn tệp & chưa có sao lưu tự động** | Trung bình | Hỏng ổ đĩa hoặc ghi đồng thời quá lớn có thể mất dữ liệu hoặc gặp lỗi khóa ghi. | Thiết lập cron backup hằng ngày tệp `server/data.db` và cân nhắc PostgreSQL khi mở rộng. |
| 4 | **Chạy HTTP trần chưa có HTTPS** | Trung bình | Dữ liệu truyền trên mạng nội bộ không được mã hóa nếu không đặt sau reverse proxy. | Triển khai sau reverse proxy có chứng chỉ TLS/HTTPS trong mạng nội bộ. |
| 5 | **UI `Lịch của tôi` chưa có nút đổi giờ** | Thấp | Người dùng cuối chỉ thao tác được đặt/hủy trên giao diện (dù API đổi giờ đã có và qua kiểm thử). | Bổ sung giao diện đổi giờ ở vòng phát triển tiếp theo. |

### Quyết định cuối cùng

- **Quyết định:** **CHO LÊN CÓ ĐIỀU KIỆN (Chạy thử nghiệm nội bộ / Pilot)** — *chưa mở rộng không kiểm soát cho toàn công ty cho đến khi có đăng nhập/phân quyền.*
- **Căn cứ:** Ứng dụng đã vượt qua 100% cổng phát hành kỹ thuật (5/5 nhóm kiểm thử + xác minh không đụng dữ liệu thật), đảm bảo không sập vì dữ liệu hỏng, từ chối dữ liệu quá lớn, nhất quán giữa các múi giờ máy chủ và bảo toàn dữ liệu khi hủy/sửa. Do đó đủ an toàn để chạy thử nghiệm cho 1–2 nhóm trong mạng nội bộ tin cậy (có HTTPS proxy và backup hằng ngày), trong khi chờ hoàn thiện xác thực người dùng để mở toàn công ty.
