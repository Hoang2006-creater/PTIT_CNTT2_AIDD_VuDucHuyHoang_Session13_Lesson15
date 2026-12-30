# Cổng Phát Hành (Release Gate) — Ứng dụng Đặt phòng họp

Tài liệu này mô tả bộ phép kiểm tự động quyết định ứng dụng **Đặt phòng họp** đã đủ điều kiện **CHO LÊN** (đưa vào sử dụng nội bộ) hay **CHƯA CHO LÊN** (chặn phát hành để sửa trước).

## 1. Cách chạy bằng một lệnh (không đụng dữ liệu thật)

Chạy toàn bộ cổng phát hành bằng **một lệnh duy nhất**:

```bash
node scripts/release-gate.js
```

Hoặc qua npm script:

```bash
npm run release-gate
```

### Nguyên tắc cô lập dữ liệu thật
- Mọi tiến trình máy chủ sinh ra trong quá trình kiểm thử đều dùng cổng ngẫu nhiên (`127.0.0.1:0`) và CSDL SQLite tạm trong thư mục tạm của hệ điều hành (`os.tmpdir()`) thông qua biến môi trường `DB_PATH`.
- Tệp CSDL thật `server/data.db` **không bao giờ bị đọc hay ghi**; script cổng phát hành còn kiểm tra dấu vân tay (trạng thái tồn tại, kích thước, thời gian sửa đổi) của `server/data.db` trước và sau khi chạy để chứng minh dữ liệu thật không hề bị đụng tới.
- Mã thoát (exit code):
  - `0`: Tất cả phép kiểm đều **ĐẠT (PASS)** -> đủ điều kiện kỹ thuật của cổng.
  - `1`: Có ít nhất một phép kiểm **TRƯỢT (FAIL)** -> **CHƯA CHO LÊN**.

---

## 2. Danh sách các phép kiểm của cổng

### Phép kiểm 1: Máy chủ không tắt vì dữ liệu hỏng
- **Lý do:** Khi đưa cho cả công ty dùng, trình duyệt cũ, lỗi mạng, gọi API sai định dạng hoặc người dùng nghịch payload có thể gửi JSON hỏng, kiểu dữ liệu sai (ví dụ `roomId` là mảng `[1]` hoặc object `{}`), URL chứa mã hóa phần trăm lỗi (`/%E0%A4%A`), hoặc payload không phải object (`null`, `[]`, số, chuỗi). Nếu một request hỏng làm crash tiến trình Node.js, toàn bộ công ty sẽ mất dịch vụ.
- **Cách chạy:**
  - Chạy trong cổng chung: `node scripts/release-gate.js`
  - Chạy riêng: `node --test --test-name-pattern="Gate 1" tests/release-gate.test.js`
- **Thế nào là đạt:**
  - Gửi JSON vỡ (`{bad`), JSON không phải object (`null`, `[]`, `"abc"`, `123`) tới `POST /api/bookings`, `PATCH /api/bookings/:id/cancel`, `PATCH /api/bookings/:id/reschedule` -> đều trả `400` (có trường `error`), không treo kết nối.
  - Gửi kiểu dữ liệu dị biệt (đặc biệt `roomId: [1]`, `roomId: {}`, `title: 123`, `date: {}`) tới `POST /api/bookings` -> trả `400`, **không** làm văng lỗi SQLite hay tắt tiến trình máy chủ.
  - Gửi URL sai mã hóa (`GET /%E0%A4%A`) -> trả `400`, không làm sập máy chủ.
  - Ngay sau toàn bộ loạt request hỏng, `GET /api/health` vẫn trả `200 { ok: true }` và máy chủ vẫn xử lý đặt phòng hợp lệ bình thường (`201`).

### Phép kiểm 2: Dữ liệu quá lớn bị từ chối
- **Lý do:** Nếu không giới hạn kích thước request body và độ dài các trường văn bản (`title`, `owner`), một người dùng dán nhầm nội dung vài megabyte (hoặc cố tình gửi payload khổng lồ) có thể làm tràn bộ nhớ (OOM), làm chậm máy chủ, hoặc phình CSDL SQLite và vỡ giao diện thẻ trên điện thoại.
- **Cách chạy:**
  - Chạy trong cổng chung: `node scripts/release-gate.js`
  - Chạy riêng: `node --test --test-name-pattern="Gate 2" tests/release-gate.test.js`
- **Thế nào là đạt:**
  - Gửi request body vượt quá giới hạn **16 KB** (ví dụ 64 KB) tới `POST /api/bookings`, `PATCH /api/bookings/:id/cancel`, hoặc `PATCH /api/bookings/:id/reschedule` -> máy chủ từ chối ngay với mã **`413 Payload Too Large`** (có thông báo lỗi tiếng Việt), không lưu vào CSDL và `GET /api/health` vẫn trả `200`.
  - Gửi request body nhỏ hơn 16 KB nhưng `title` dài quá **200 ký tự** hoặc `owner` dài quá **100 ký tự** -> máy chủ từ chối với mã **`400 Bad Request`**, không tạo lịch mới.

### Phép kiểm 3: Kết quả không phụ thuộc múi giờ máy chủ
- **Lý do:** Máy phát triển ở Việt Nam (`UTC+7`), nhưng máy chủ cloud/container thường chạy mặc định ở `UTC`, `America/New_York` (`UTC-5`/`UTC-4`) hoặc `Asia/Tokyo` (`UTC+9`). Nếu logic kiểm tra "lịch đã bắt đầu hay chưa" khi hủy/đổi giờ hoặc tính toán ngày lặp hằng tuần dựa vào múi giờ hệ điều hành, ứng dụng sẽ cho hủy nhầm lịch đang họp hoặc chặn nhầm lịch tương lai khi triển khai lên server thật.
- **Cách chạy:**
  - Chạy trong cổng chung: `node scripts/release-gate.js`
  - Chạy riêng: `node --test --test-name-pattern="Gate 3" tests/release-gate.test.js`
- **Thế nào là đạt:**
  - Khởi động đồng thời 3 máy chủ độc lập với biến môi trường `TZ=UTC`, `TZ=America/New_York`, và `TZ=Asia/Ho_Chi_Minh`.
  - Trên cả 3 máy chủ, tạo cùng một bộ lịch: một lịch tương lai gần theo giờ Việt Nam (`UTC+7`), một lịch đang diễn ra/đã qua theo giờ Việt Nam, và một chuỗi lịch lặp hằng tuần băng qua mốc chuyển tháng/năm (`2030-12-28` -> `2031-01-04`, `2031-01-11`).
  - Kết quả HTTP status và dữ liệu trả về của `POST /api/bookings`, `GET /api/rooms?date=...`, `PATCH /api/bookings/:id/cancel`, và `PATCH /api/bookings/:id/reschedule` phải **giống hệt nhau** trên cả 3 múi giờ.
  - Hàm `getCurrentLocalDateTime(new Date('2030-12-11T17:30:00Z'))` luôn trả về `{ date: '2030-12-12', time: '00:30' }` (ngày giờ Việt Nam) bất kể `TZ`.

### Phép kiểm 4: Dữ liệu người dùng không bị mất khi hủy hoặc sửa
- **Lý do:** Lịch sử đặt phòng là dữ liệu nghiệp vụ quan trọng (theo `AGENTS.md` mục 7, hủy lịch chỉ đổi trạng thái thành `Đã hủy`, không được xóa dòng). Khi người dùng hủy lịch hoặc đổi giờ (kể cả khi đổi giờ bị lỗi trùng lịch hoặc dữ liệu sai), mọi thông tin gốc (`title`, `owner`, `roomId`, `date`, `seriesId`) và các lịch của người khác phải được bảo toàn, tồn tại bền vững sau khi khởi động lại máy chủ.
- **Cách chạy:**
  - Chạy trong cổng chung: `node scripts/release-gate.js`
  - Chạy riêng: `node --test --test-name-pattern="Gate 4" tests/release-gate.test.js`
- **Thế nào là đạt:**
  - **Khi hủy lịch (`PATCH /api/bookings/:id/cancel`):** Bản ghi **không bị xóa** khỏi `GET /api/bookings`; `status` chuyển thành `'cancelled'`; các trường `title`, `owner`, `roomId`, `date`, `startTime`, `endTime`, `seriesId` giữ nguyên y hệt; khung giờ được mở lại để đặt mới; sau khi tắt và khởi động lại máy chủ trên cùng tệp DB tạm, bản ghi `'cancelled'` vẫn còn nguyên.
  - **Khi sửa/đổi giờ (`PATCH /api/bookings/:id/reschedule`):**
    - Nếu thành công (`200`): chỉ `startTime` và `endTime` thay đổi; `title`, `owner`, `roomId`, `date`, `status`, `seriesId` giữ nguyên; không ảnh hưởng lịch khác.
    - Nếu thất bại (`400` giờ sai hoặc `409` trùng giờ / đã hủy / đã qua): bản ghi gốc giữ nguyên `startTime`, `endTime`, `status` và mọi trường khác, không bị ghi đè hay xóa mất.
  - **Khi hủy chuỗi (`scope: 'following'`):** Các buổi đã qua hoặc trước mốc chọn giữ nguyên `'booked'`, các buổi tương lai từ mốc chọn chuyển `'cancelled'` (không xóa bản ghi nào).

### Phép kiểm 5 (Bổ sung): Bộ kiểm thử hồi quy hiện có & Bảo vệ dữ liệu thật
- **Lý do:** Đảm bảo các bản vá cho cổng phát hành không làm vỡ bất kỳ nghiệp vụ cốt lõi nào đã có (`date.test.js`, `booking.api.test.js`, `safety.api.test.js`), đồng thời xác minh `server/data.db` không bị thay đổi.
- **Cách chạy:** Chạy tự động trong `node scripts/release-gate.js` (chạy `node --test`).
- **Thế nào là đạt:** 100% test hồi quy đạt (`fail: 0`) và `server/data.db` không bị tạo mới hay sửa đổi.

---

## 3. Rủi ro còn lại sau khi qua cổng

Ngay cả khi toàn bộ 5 phép kiểm trên đều **ĐẠT**, hệ thống vẫn còn các rủi ro nghiệp vụ và vận hành sau đây chưa được giải quyết trong phạm vi hiện tại:

1. **Không có đăng nhập và phân quyền (Rủi ro cao):** Theo thiết kế hiện tại (`AGENTS.md` mục 6), ứng dụng mặc định dùng tài khoản `Nam` và không có xác thực. Bất kỳ ai trong mạng công ty đều có thể xem, hủy hoặc đổi giờ lịch của người khác (hoặc gọi thẳng API với `owner` bất kỳ).
2. **Chưa có giới hạn tần suất (Rate Limiting):** Cổng đã chặn từng request quá lớn (> 16 KB), nhưng chưa chặn kịch bản một máy khách gửi hàng nghìn request nhỏ liên tiếp làm quá tải CPU/SQLite hoặc tạo rác hàng loạt lịch đặt.
3. **Giới hạn đồng thời của SQLite đơn tệp và chưa có sao lưu tự động:** Dữ liệu lưu trong một tệp `server/data.db` cục bộ; nếu triển khai đa tiến trình hoặc mất ổ đĩa mà không có lịch backup định kỳ, dữ liệu có thể mất hoặc gặp lỗi khóa ghi khi lưu lượng cao.
4. **Chưa có HTTPS và kiểm soát nguồn gốc (CORS/Security Headers) ở tầng ứng dụng:** Nếu chạy trực tiếp qua HTTP trần trong mạng công ty mà không đặt sau reverse proxy (Nginx/Caddy) có HTTPS, lưu lượng không được mã hóa.
5. **Giao diện `Lịch của tôi` chưa có nút đổi giờ trực tiếp:** Backend đã hỗ trợ `PATCH /api/bookings/:id/reschedule` và được kiểm thử đầy đủ, nhưng người dùng cuối trên UI hiện mới có thao tác đặt và hủy.

## 4. Quyết định phát hành

- **Quyết định:** **CHO LÊN CÓ ĐIỀU KIỆN (Pilot / Nội bộ hạn chế)** — *Chưa khuyến nghị mở rộng không kiểm soát cho toàn công ty nếu chưa có đăng nhập/phân quyền.*
- **Lý do quyết định:**
  - Về mặt **độ ổn định và an toàn dữ liệu cơ bản**, ứng dụng đã vượt qua 100% cổng phát hành (không sập vì dữ liệu hỏng, từ chối dữ liệu quá lớn, nhất quán mọi múi giờ, không mất dữ liệu khi hủy/sửa, toàn bộ test hồi quy đạt).
  - Do đó có thể **cho chạy thử nghiệm nội bộ trong mạng LAN/VPN tin cậy** (kèm reverse proxy HTTPS và sao lưu `server/data.db` hằng ngày) cho 1–2 nhóm nhỏ dùng trước.
  - Trước khi mở chính thức cho **toàn công ty**, cần bổ sung thêm vòng 2: đăng nhập nội bộ (SSO/Google Workspace hoặc tài khoản nhân viên) và kiểm tra quyền sở hữu (`owner`) khi hủy/đổi giờ.
