# TODO — Kubernetes và Compose (cập nhật 2026-11-25)

Trạng thái: **chưa commit**. Toàn bộ code Giai đoạn 1 nằm trong working tree. Bản này đã được cài và app đang chạy bản mới.

## Đã xong và đã kiểm tra
- Backend `kind_access.rs`:
  - port API cố định 16443–16999;
  - export/remove kubeconfig sang host (có khôi phục context trước đó);
  - mở host terminal;
  - diff/apply YAML;
  - log nhiều pod theo selector.
- Chọn port API có xét port binding của mọi node kind, kể cả cluster đang dừng hoặc tạo ngoài app (`bound_api_ports`). Đã kiểm tra live: `phase1` giữ 16443 thì cluster mới nhận 16444.
- **Bug tạo cluster qua app/MCP lỗi `kubeadm init`: ĐÃ SỬA.**
  - Nguyên nhân: state containerd cũ của node cùng tên không xoá được. Lý do:
    - overlayfs để lại thư mục `work/work` mode 000;
    - file trong image layer thuộc subuid của engine rootless.
  - Khi tạo lại cluster cùng tên, kubelet chạy lại static pod cũ, nên kubeadm bị timeout.
  - Cách sửa:
    - `remove_state_dir` thử xoá thường trước; nếu lỗi thì chạy `unshare --map-auto --map-root-user rm -rf` (user namespace map giống engine);
    - trước khi tạo, state cũ bị xoá; nếu không xoá được thì báo lỗi rõ ràng.
  - Kiểm tra live: `cluster_create phase2` qua MCP thành công. `cluster_delete` dọn sạch thư mục state.
- Cleanup khi xoá cluster giờ lấy thư mục state từ **mount thật** của node (`/var/lib/containerd`). Mount được kiểm tra chặt theo dạng `…/kind-nodes/<name>/nodeN`. Lý do: cluster tạo trước khi app đổi tên (ví dụ `mycluster`) có state nằm ở `~/.local/share/docker-manager/…`.
- Tab Services có nút Logs theo selector. Viewer YAML tự nạp lại sau khi apply. Kind giữ dòng `ERROR:`. Có patch timeout cho kubeadm.
- Đã xoá các cluster test `phase1`, `phase2`, `phase3`.
- Test: Rust 319 pass, clippy sạch, `npm test` 93 pass, tsc sạch.

## Còn lại
1. **Xem UI bằng mắt** (agent-desktop không đọc được webview và không chụp được màn hình trên Wayland):
   - danh sách cluster dạng hàng một dòng;
   - menu "…";
   - các modal Apply YAML, Logs, kubectl shell;
   - bulk start/stop;
   - mở host terminal.
2. Dọn thư mục state mồ côi. Các thư mục này không còn cluster nào dùng. Tổng khoảng 2.6G, có file thuộc subuid nên phải xoá trong user namespace:
   - `~/.local/share/hsx2dock/dtype-compat/kind-nodes/{cluster,fix3,my-cluster,mycluster}`. Riêng `mycluster` ở đây là bản mồ côi; cluster thật dùng thư mục legacy.
   - `~/.local/share/docker-manager/dtype-compat/kind-nodes/{phase1,phase3}`.
   - Cân nhắc thêm nút "Dọn state mồ côi" trong app.
3. `mycluster` dùng port ephemeral 42129, nên host không truy cập được. Muốn dùng từ host thì phải tạo lại.
4. Hỏi user trước khi commit.

## Giai đoạn 1 — sửa UI/UX
- [x] Toàn app dùng góc vuông: `tailwind.config.js` đặt mọi `rounded-*` = 0; các pill `rounded-full` đổi sang `rounded-none`. Chỉ chấm trạng thái và spinner còn tròn.
- [x] ClusterCard thiết kế lại (đã xem preview ở 1440 / 1200 / 560px):
  - header gồm icon trạng thái màu và icon badge có tooltip;
  - info panel rộng cố định;
  - 4 chart Pods / CPU / Memory / Disk xếp 4 → 2 → 1 cột;
  - hàng nút ở footer.
- [x] Disk = writable layer + thư mục state containerd của node (du, cache 60s), có lịch sử cho chart.
- [x] Panel info dạng ô kẻ chia: Uptime | Nodes sát nhau, API server, Forwarded (bỏ port API trùng). Nodes tô vàng khi thiếu node.
- [x] Auto-start chuyển lên header thẻ. Bỏ chọn nhiều cluster; toolbar chỉ còn Start all / Stop all (áp dụng cho mọi cluster).
- [ ] Xem lại trên app thật các màn khác sau khi đổi sang góc vuông (Dashboard, Containers, Images, Gateway, Settings, các modal). Gom thêm lỗi UI/UX còn lại.

## Giai đoạn 2 — Tạo cluster và node
### 2.1 Wizard tạo cluster nâng cao
- [x] Backend:
  - `create_kind_cluster` nhận `ClusterSpec` gồm `k8s_version`/image, `control_planes` (1 hoặc 3 = HA), `workers`, `ingress_ports` (map 80/443 vào control-plane kèm label `ingress-ready=true`), `extra_mounts` (hostPath→containerPath, ro), `extra_port_mappings`, `pod_subnet`/`service_subnet`, `feature_gates`;
  - sinh kind config bằng hàm thuần, có test;
  - kiểm tra port host 80/443 trùng hoặc bị chiếm; giữ port API cố định 16443–16999 và extraMounts d_type cho mỗi node.
- [x] Danh sách phiên bản: bảng tag `kindest/node` ứng với kind v0.33.0 (có digest). Đánh dấu image đã pull sẵn.
- [x] Preset dựng sẵn và preset của người dùng (lưu trong config):
  - "Dev nhỏ" (1 node);
  - "Ingress" (1 node + 80/443);
  - "HA" (3 CP + 2 worker);
  - "Multi-worker".
- [x] UI wizard nhiều bước:
  1. Cơ bản (tên, version);
  2. Topology (CP/worker);
  3. Mạng (port, subnet);
  4. Mounts;
  5. Xem trước YAML (chỉnh tay được, validate).
  Khi tạo, hiện tiến trình.
- [x] MCP: `cluster_create` nhận spec đầy đủ, `cluster_preview_config`.
- [x] Test: sinh config, validate (trùng port, mount không tồn tại, HA với số CP chẵn).

### 2.2 Local registry dùng chung
- [x] Backend:
  - tạo/khởi động/xoá container `kind-registry` (`registry:2`) trên network `kind`, port host cố định;
  - volume để giữ dữ liệu;
  - trạng thái, dung lượng, danh sách repo/tag qua `/v2/_catalog`.
- [x] Nối registry vào cluster:
  - containerd `config_path` + `hosts.toml` (`localhost:<port>` → `kind-registry:5000`) cho mọi node, cả cluster đã có;
  - ConfigMap `local-registry-hosting` trong `kube-public`.
- [x] Wizard có tuỳ chọn "Dùng local registry" (thêm `containerdConfigPatches`).
- [x] Trang Images: nút "Push vào local registry" (tag rồi push), lọc và xoá image trong registry.
- [x] MCP: `registry_status`, `registry_push_image`, `registry_list`. — tên thực tế: `local_registry_status`, `local_registry_start`, `local_registry_remove`, `local_registry_push`, `cluster_connect_registry`.

### 2.3 Thêm/bớt worker node
- [x] Backend:
  - thêm worker vào cluster đang chạy: tạo container node cùng image/network/labels kind, extraMounts d_type riêng, rồi `kubeadm join` với token từ control-plane;
  - bớt worker: `kubectl drain` → `delete node` → xoá container và state dir;
  - chặn khi cluster đang busy.
- [x] UI: nút +/– node trong ClusterMonitor (tab Nodes), có tiến trình và xác nhận.
- [x] MCP: `cluster_add_worker`, `cluster_remove_worker` (cần confirm). — tên thực tế: `cluster_add_worker`, `cluster_remove_node`.

## Giai đoạn 3 — Mạng và kết nối
### 3.1 Catalog addon
- [x] Mô hình addon: manifest/Helm, phiên bản ghim, bước chờ ready, điều kiện tiên quyết (ingress cần port 80/443 và label `ingress-ready`).
- [x] Các addon:
  - ingress-nginx (bản cho kind);
  - MetalLB (tự tính dải IP từ subnet của network `kind`);
  - cert-manager (thêm ClusterIssuer self-signed);
  - Kubernetes Dashboard (token admin, port-forward).
- [x] Trạng thái từng addon: chưa cài / đang cài / ready / lỗi. Có gỡ cài đặt.
- [x] UI: tab Addons trong ClusterMonitor, dạng thẻ catalog, xem log khi cài.
- [x] MCP: `addon_list`, `addon_install`, `addon_uninstall`.

### 3.2 Domain qua Gateway của app
- [x] Map host `*.local` (hoặc domain tuỳ chọn) qua Gateway (Caddy) tới ingress của cluster (port 80/443 đã map). — `ingress_expose` thêm route Caddy `k8s-<cluster>-<host>` tới cổng ingress 80 của cluster.
- [x] Khi tạo Ingress từ UI: chọn domain, tự thêm route Gateway và bản ghi hosts; TLS qua cert-manager hoặc Caddy internal CA. — Giới hạn: app không sửa `/etc/hosts`. Domain cần DNS hoặc hosts trỏ về 127.0.0.1. TLS do Caddy cấp (internal CA).
- [x] UI: danh sách Ingress cùng URL truy cập; nút mở trình duyệt.

### 3.3 Quản lý port-forward
- [x] Backend:
  - `kubectl port-forward` chạy nền (svc/pod), quản lý tiến trình;
  - tự kết nối lại khi pod restart;
  - chọn port host trống ngoài dải ephemeral;
  - dừng tất cả khi cluster stop hoặc app thoát.
- [x] Lưu danh sách forward để bật lại khi cluster start (tuỳ chọn).
- [x] UI: nút Forward ở tab Services/Pods; panel "Port-forwards" trên ClusterCard.
- [x] MCP: `portforward_start`, `portforward_stop`, `portforward_list`.

### 3.4 Liên kết service giữa các cluster
- [x] Các cluster cùng network `kind`. Tạo Service ExternalName/Endpoints trỏ tới NodePort hoặc LoadBalancer IP (MetalLB) của cluster kia.
- [x] UI: chọn service nguồn → cluster đích → tên alias. Danh sách các liên kết, kiểm tra kết nối.
- [x] MCP: `cluster_link_service`, `cluster_unlink_service`.

## Giai đoạn 4 — Helm và clone
### 4.1 Helm releases
- [x] Cài binary helm riêng của app (giống kind), ghim phiên bản và kiểm tra checksum.
- [x] Danh sách release (`helm list -A -o json`), xem values/manifest/history, upgrade, rollback, uninstall.
- [x] Repo: thêm/xoá, tìm chart (`helm search repo`), cài chart với values editor (YAML có diff) và namespace.
- [x] UI: tab Helm trong ClusterMonitor.
- [x] MCP: `helm_list`, `helm_install`, `helm_upgrade`, `helm_rollback`, `helm_uninstall` (cần confirm). — upgrade dùng `helm_install` với `upgrade: true`; có thêm `helm_release`, `helm_repo_*`, `helm_search`, `helm_show_values`.

### 4.2 Clone/snapshot cluster
- [x] Snapshot:
  - dừng cluster, `docker commit` từng node thành image `hsx2dock-snap/<cluster>:<tag>`;
  - lưu kind config và metadata;
  - chép state dir containerd của node (dùng chung đường dẫn xoá/chép trong userns).
- [x] Clone: tạo cluster mới từ snapshot (tên mới, port API mới). Xử lý chứng chỉ và hostname: ghi lại hoặc cảnh báo giới hạn. — Clone giữ tên node Kubernetes cũ (`--hostname-override`), container dùng hostname mới và IP tĩnh trên network `kind`, `ExtraHosts` map tên cũ về node của clone. Chỉ clone được cluster 1 control-plane.
- [x] Danh sách snapshot, dung lượng, xoá, khôi phục.
- [x] MCP: `cluster_snapshot`, `cluster_clone`, `snapshot_list`, `snapshot_delete`. — tên thực tế: `cluster_snapshot_create`, `cluster_snapshot_list`, `cluster_snapshot_delete`, `cluster_snapshot_restore`, `cluster_clone`.

## Giai đoạn 5 — Giám sát
### 5.1 Cảnh báo sự cố qua thông báo desktop
- [x] Watcher nền cho cluster đang chạy, theo dõi:
  - pod CrashLoopBackOff/ImagePullBackOff/OOMKilled;
  - node NotReady;
  - API không phản hồi;
  - PVC Pending;
  - restart tăng đột biến.
- [x] Chống spam: gộp sự kiện, cooldown cho mỗi đối tượng, chỉ báo khi trạng thái đổi.
- [x] Cấu hình: bật/tắt theo cluster và theo loại sự cố (tích hợp NotificationsCard hiện có). Bấm vào thông báo thì mở đúng cluster/pod.
- [x] MCP: `cluster_alerts` (danh sách sự cố gần đây).

### 5.2 Biểu đồ lịch sử tài nguyên
- [x] Lưu mẫu CPU, mem, disk, pods theo cluster/node ra file (ring buffer: 24h ở độ phân giải 1 phút, 7 ngày ở 15 phút). — Giới hạn: lưu CPU, mem, số pod theo cluster; chưa lưu disk và chưa tách theo node.
- [x] Tuỳ chọn metrics-server addon để lấy số liệu theo pod/namespace.
- [x] UI: tab History trong ClusterMonitor, chọn khoảng thời gian (1h/6h/24h/7d), chồng nhiều series, tooltip.
- [x] Sparkline trên ClusterCard dùng dữ liệu lịch sử thật (không mất khi reload).


## Kiểm tra Giai đoạn 2–5 (2026-11-25)
Test live qua `hsx2dock-mcp` trên cluster `lab` (1 CP + 1 worker) và bản clone `lab2`:
- Tạo cluster theo spec (worker, ingress, local registry): OK. Thêm và bớt worker: OK. Push vào `localhost:5001` rồi pod pull lại: OK.
- Addon ingress-nginx, MetalLB, metrics-server, cert-manager, dashboard: cài và gỡ OK.
- Ingress qua cổng 18080 và qua Caddy (HTTP/HTTPS): OK.
- Port-forward service → `127.0.0.1:18555`: OK.
- Helm repo/search/install/upgrade/rollback: OK.
- Snapshot, restore tại chỗ, clone, xoá snapshot: OK. Cluster đi qua engine restart, IP tĩnh của clone được giữ.
- Service link lab → lab2 qua LoadBalancer, DNS trong pod: OK.
- GUI: history ghi mỗi phút vào `~/.local/share/hsx2dock/kind-history/`. Thông báo desktop "Cluster lab: 2 new problems" (crash-loop, image-pull) đã bắn.

Lỗi tìm thấy khi test và đã sửa:
- ingress-nginx v1.15.1 không ghim controller vào node `ingress-ready` → patch nodeSelector. Chờ bằng `rollout status` thay vì `wait Available`.
- Host kubeconfig cho port-forward/Helm ghi nhầm đường dẫn thay vì nội dung → dùng `kind get kubeconfig`.
- MetalLB của mọi cluster dùng chung một dải IP → mỗi cluster một khối 16 địa chỉ riêng; gán lại sau restore và clone.
- Docker 29 đăng ký hostname vào DNS của network: clone giữ hostname cũ làm hai cluster lẫn node của nhau → hostname mới, IP tĩnh, `ExtraHosts`, `--hostname-override`. Quét mọi DaemonSet/Deployment còn trỏ endpoint cũ (kindnet).
- Kubernetes 1.37 để container crash-loop ở trạng thái `terminated` giữa các lần back-off → coi là crash-loop khi exit ≠ 0 và restart ≥ 3.
- `cluster_alerts` qua MCP rỗng (watcher chỉ chạy trong GUI) → MCP quét live.
- Xoá snapshot đang được node dùng bị từ chối → chỉ gỡ tag image.
- Registry không tự chạy lại sau engine restart → tự bật khi cluster đã nối registry khởi động.
- Auto-heal "stale endpoint" làm mất IP tĩnh → giữ IPAM config khi nối lại.
- Tên clone ở UI không theo luật backend → `validateClusterName` theo `check_cluster_name`.

Chưa kiểm tra bằng mắt: giao diện các tab mới (Addons, Ingress, Helm, Forwards, History, Alerts, Snapshots). Lý do: trên Wayland, công cụ tự động không chụp và không điều khiển được cửa sổ app.

## Compose — Orchestration & Gateway › Compose (cập nhật 2026-11-25)

Trạng thái: **chưa commit**. Code nằm trong working tree. Bản release đã được cài, app đang chạy bản mới.

### C1 — Đã xong và đã kiểm tra

#### Backend (Rust)
- [x] `docker/compose.rs` viết lại:
  - `Target` (file, project, env_file, profiles) dựng global args: `--ansi never --progress plain`. Tên project và service được kiểm tra trước khi chạy.
  - Up options: force_recreate, remove_orphans, services, profiles, env_file. Down options: remove_volumes, remove_orphans. Down dùng `--profile '*'`.
  - Action theo service: start, stop, restart, up, recreate, scale (tối đa 100).
  - Chạy dạng streaming: mỗi dòng output thành event `compose-progress {op_id, line}`. Timeout: query 60s, thao tác 15 phút.
  - `config --format json` → `ComposeModel` (services, depends_on, ports, profiles, healthcheck, replicas, container_name).
  - Validate YAML chưa lưu qua stdin (`-f -` + `--project-directory`).
  - Quét thư mục tìm file compose (bỏ qua thư mục ẩn, node_modules, target…; giới hạn 200 kết quả).
  - Đọc/ghi `.env`: chặn đường dẫn tuyệt đối và `..`. Ghi có kiểm tra (so với nội dung gốc, ghi file tạm rồi rename, giữ quyền file).
- [x] `commands/compose.rs`: danh sách project gộp 3 nguồn (Settings, project đã ghim, label container). Cache model theo mtime của file compose và `.env`.
- [x] Lệnh mới: pin/unpin, scan, service action, validate, đọc/lưu file compose, đọc/lưu env, mở thư mục.
- [x] Config: `compose_projects` (danh sách ghim). `preserve_owned_fields` giữ trường này khi lưu Settings.
- [x] MCP:
  - `compose_up`, `compose_down` (cần confirm), `compose_logs` (lọc theo service) có thêm tuỳ chọn;
  - tool mới: `compose_service_action`, `compose_config`, `compose_project_pin`, `compose_project_unpin`, `compose_scan`.

#### Frontend
- [x] Thư viện:
  - `lib/composeProject.ts`: gộp service khai báo với container, trạng thái, ports, health, lọc, sắp xếp, layer phụ thuộc, domain mặc định.
  - `lib/dotenv.ts`: parse và serialize giữ nguyên comment.
  - `lib/textDiff.ts`: diff LCS có ngữ cảnh.
  - Test: `lib/compose.test.ts`.
- [x] `ComposePage` viết lại:
  - Header: Add project, Refresh.
  - Toolbar: tìm kiếm, lọc trạng thái kèm số đếm, sắp xếp.
  - Card full-width, empty state, skeleton.
  - Tự làm mới mỗi 5s (dừng khi cửa sổ ẩn). CPU/RAM theo `container-stats-tick`.
- [x] `ComposeProjectCard`:
  - icon trạng thái, badges (lỗi file, health, env, profiles);
  - action: Up/Restart, Stop, Mở chi tiết;
  - menu ⋯: Up có tuỳ chọn, Ghim/Bỏ ghim, Copy path, Mở thư mục, Down;
  - info strip: Services, Containers, Ports, CPU, Memory, Source.
- [x] `ComposeDrawer`, 6 tab:
  - **Services:** action theo từng service, replicas, ports, health, CPU/RAM, domain Gateway.
  - **Logs:** realtime, lọc theo service.
  - **Graph:** đồ thị `depends_on`.
  - **Compose file:** editor, Validate, Diff, Revert, Save, Save & apply. Ctrl+S để lưu.
  - **Env:** bảng hoặc text thô, ẩn giá trị bí mật, cảnh báo key trùng hoặc sai tên.
  - **Terminal:** shell vào container đang chạy.
  - Đóng drawer khi chưa lưu sẽ hỏi xác nhận. Editor vẫn mounted khi chuyển tab.
- [x] Dialogs:
  - Add project (nhập path hoặc quét thư mục);
  - Up options (profiles, env file, force recreate, remove orphans);
  - Down (remove orphans, remove volumes);
  - Scale;
  - Expose qua Gateway (chọn port, domain, path; lưu route; mở URL).
- [x] `ComposeProgressPanel`: panel thao tác góc dưới phải, có spinner, output trực tiếp, thời gian chạy, lỗi; dọn được thao tác đã xong.
- [x] `GroupLogsModal` có prop `embedded` để nhúng vào drawer.

#### Kiểm tra
- [x] Rust: 366 tests pass, clippy sạch. Frontend: 185 tests pass, `tsc` sạch.
- [x] Test live qua MCP trên project `cdemo` (web → api → db, `debug` thuộc profile `tools`, có `.env`):
  - scan, validate (YAML đúng và sai), pin, up có profile và env_file;
  - restart, scale db=2 rồi về 1, up service có profile;
  - logs lọc theo service;
  - scale thiếu replicas báo lỗi đúng; `compose_down` bắt buộc confirm.

### C2 — Việc còn lại (ưu tiên cao)
- [ ] **Kiểm tra UI bằng mắt.** Trên Wayland, công cụ tự động không chụp và không điều khiển được cửa sổ app. Cần mở trang Compose và đi hết:
  - card;
  - toolbar (tìm kiếm, lọc, sắp xếp);
  - 6 tab trong drawer;
  - các dialog;
  - panel tiến trình;
  - Expose rồi mở domain qua Gateway.
- [ ] Commit khi đã xem xong UI.
- [x] Restart/Stop/Down theo project có `op_id` và stream output vào panel tiến trình (`compose::project_action_streaming`). Nhóm container và MCP vẫn dùng bản không stream.
- [x] ScaleDialog cảnh báo khi số replicas khác file: lần Up thường sau sẽ đưa về giá trị trong file. Muốn giữ thì sửa `deploy.replicas` trong tab Compose file.
- [x] Validate tìm ra dòng lỗi (`lib/yamlLocate.ts`, có test) từ ba dạng lỗi: `yaml: line N`, key path `services.web.portz` và `service "web" depends on…`. Editor tô đỏ số dòng lỗi và có nút "Go to line N".
- [x] Tab Env: mỗi dòng có id ổn định (`uid`), nên xoá hoặc thêm dòng không làm lệch trạng thái ẩn/hiện. Revert ẩn lại mọi giá trị.
- [x] Drawer và lựa chọn project dùng key `name|path`. Trạng thái busy vẫn theo tên project, vì cùng tên nghĩa là cùng một bộ container.

### C3 — Tính năng mở rộng (2026-11-26, đã làm, chưa commit)
#### C3.1 Pull và build
- [x] `compose pull` theo project (menu ⋯, tuỳ chọn ignore failures) hoặc theo service (tab Services), output stream vào panel tiến trình.
- [x] `compose build` với `--no-cache` và `--pull`, theo project hoặc theo service.
- [x] Badge "N image updates" trên card và badge theo service: so RepoDigests local với registry (dùng credential đã lưu, cache 15 phút, timeout 20s). Bấm badge để pull đúng các service đó.

#### C3.2 Tạo project mới
- [x] Nút "New project": 6 template (nginx, web + postgres, wordpress + mariadb, postgres + pgadmin, redis, node build + watch), `.env` có mật khẩu ngẫu nhiên, sửa YAML trước khi tạo, ghim, Up now.
- [x] Từ một container group: sinh YAML từ inspect (bỏ giá trị trùng image, volume và network ngoài là `external`), cảnh báo phải dừng container gốc trước khi Up.
- [x] Import archive đã export.

#### C3.3 Nhiều file và override
- [x] Tự nhận `compose.override.yaml` cạnh file chuẩn và thêm vào `-f`. Up dialog có checkbox "Merge <override>". Card có badge override. Tab Compose file chọn base hoặc override; validate override cùng base.
- [x] Tab "Merged config" chỉ đọc (`compose config`).

#### C3.4 Theo dõi sâu hơn
- [x] Event stream Docker theo label compose: trang refresh khi có event (debounce 600ms), polling dự phòng 30s.
- [x] Lịch sử CPU/RAM 60 mẫu mỗi project, sparkline trên card.
- [x] Cảnh báo crash (exit ≠ 0), restart loop (3 lần trong 5 phút), unhealthy: badge đỏ trên card, toast, thông báo desktop (Settings › Notifications › Compose alerts, có mute theo project).
- [x] Chi tiết healthcheck trong tab Services: status, failing streak, test, interval/timeout/retries, các lần chạy gần nhất và output.

#### C3.5 Editor
- [x] CodeMirror 6: tô màu YAML, gập khối, tìm kiếm, lint dòng lỗi, gợi ý key và giá trị compose.
- [x] Poll file mỗi 3s: tự reload khi không có bản nháp, có banner xung đột khi đang sửa.

#### C3.6 Khác
- [x] `compose watch` bật/tắt theo project (chỉ khi có `develop.watch`), badge "watching", dừng hết khi thoát app.
- [x] Export project (tar.gz, `.env` tuỳ chọn, ẩn secret) vào `~/hsx2dock-backups/projects`.
- [x] Tab Volumes: dung lượng, ai đang dùng, backup ra `~/hsx2dock-backups/volumes`, restore (bị chặn khi container đang chạy dùng volume).
- [x] MCP: `compose_read_file`, `compose_save_file` (confirm, validate trước khi ghi), `compose_env_get` (ẩn secret trừ khi `reveal`), `compose_env_set` (confirm). Đã test live qua `hsx2dock-mcp`.

#### Kind
- [x] Settings › Kubernetes › "Unused node state": liệt kê thư mục state của cluster không còn tồn tại (không bị mount, không có cluster trùng tên, cũ hơn 15 phút), xoá có xác nhận, backend kiểm tra lại trước khi xoá.

#### Còn lại
- [ ] Kiểm tra bằng mắt trên UI: các tab drawer mới (Volumes, Merged, chọn file override), badge trên card, New project, Export, health details, Compose alerts trong Notifications, Unused node state.
- [x] Test live trên engine (project test 4 service): pull, build `--pull`, Up qua MCP có merge override (`FROM_OVERRIDE=yes`), `compose watch` sync file vào container, backup và restore volume bằng đúng lệnh helper của app, thông báo desktop cho crash, unhealthy và restart loop (mỗi loại đúng một lần).
- [ ] Chưa test live bước xoá nội dung volume trước khi restore (`find /data ... rm`), chỉ test restore vào volume rỗng.
- [ ] Op pull/build/volume mở từ drawer hiện ở dải output riêng trong drawer, chưa hiện trong panel tiến trình của trang.
- [ ] Menu ⋯ dùng `ClusterOverflowMenu` và `Button` mặc định còn bo góc (`rounded-lg`).


## Sắp xếp danh sách và dọn route Gateway (2026-11-26, chưa commit)
- [x] Thứ tự network trên thẻ container cố định A→Z (backend `sort_names`, frontend `sortNames`).
- [x] Helper chung `lib/listSort.ts` (natural, không phân biệt hoa thường, giá trị trống xếp cuối, tie-break theo tên), hook `useListSort` nhớ lựa chọn theo trình duyệt, component `SortControl` (key + chiều tăng/giảm).
- [x] Áp dụng cho: group container (name, created, containers, running; compose vẫn nằm trên group của user; thứ tự thành viên trong group vẫn theo kéo thả), Images (name, size, created), Volumes (name, size, driver, in use), Networks (name, driver, subnet), Gateway routes (domain, type, container, status, target).
- [x] Gateway › Auto-clear orphans: toggle lưu vào config (`gateway_auto_clear_orphans`), sweeper chạy mỗi 30s, xoá route mapped có container đã bị xoá sau 90s grace, bỏ qua khi engine lỗi hoặc danh sách container rỗng; event `gateway-routes-pruned` cập nhật UI và toast.
- [x] Nút "Clear N orphaned" xoá ngay (không grace). Cột container ghi "deleted" thay cho "offline" khi container không còn.
- [x] Group container: kéo thả để sắp xếp theo ý (tay nắm ở đầu card, chỉ trong cùng khu compose hoặc khu group của user), thứ tự lưu vào config; sort mặc định "custom (drag)". Ô tìm group theo tên cạnh dropdown sort; kéo thả tắt khi đang tìm.
- [ ] Kiểm tra bằng mắt trên UI: SortControl trên 5 danh sách, toggle và nút Clear trong Gateway, kéo thả group.
- [ ] Test live sweeper: tạo container + route mapped, xoá container, chờ ~2 phút, route biến mất.

## Thiết kế lại update binary trong Settings (2026-11-26, chưa commit)
- [x] Nguyên nhân Settings nháy và nhảy về tab General khi update engine: `engine-state-changed` tăng `refreshKey`, Settings không nằm trong `REFRESH_IN_PLACE` nên bị remount (mất tab, mất tiến độ, `config` null nên trang trắng). Đã thêm `settings` vào `REFRESH_IN_PLACE`, Settings nhận `refreshKey` để tự nạp lại CLI/Caddy status tại chỗ, tab đang mở được giữ ở module state.
- [x] Store chung `lib/binaryUpdates.ts` (sống qua remount): check có cache 30 phút (lỗi 10 phút), không check trùng, mỗi binary chỉ 1 lần cài, nhận `engine-install-progress` một lần cho cả app. Model thuần `lib/binaryUpdateModel.ts` + test.
- [x] Panel chung `BinaryUpdatePanel` cho Engine, Docker CLI, Compose, Caddy, kind: badge trạng thái, installed → latest, "checked N min ago", nút Check / Update / Install, tiến độ + log nhúng ngay dưới. Chỉ tự check khi tab của nó đang mở.
- [x] Dấu chấm trên tab Settings: xanh nhấp nháy khi đang update, vàng khi có bản mới. Update engine có hộp xác nhận nói rõ engine sẽ dừng rồi khởi động lại.
- [x] Cài kind từ trang Kubernetes cũng đi qua store chung, nên không chạy song song với update trong Settings.
- [ ] Kiểm tra live: update engine thật, xem tiến độ không bị mất khi engine restart.

## Rà soát hiệu năng và rò rỉ (2026-11-26, chưa commit)
- [x] dockerd ngốn ~12% CPU khi app idle. Nguyên nhân: `containers/json?size=true` (đo bằng strace) chạy mỗi 60s, mỗi lần ~12s CPU và RSS dockerd tăng ~350 MB trên fuse-overlayfs. Đã đổi `container_sizes` và kích thước node kind sang cache 5 phút, trả kết quả cũ ngay và tính lại trong nền. ContainerGroupsBar hỏi size mỗi 120s thay vì 30s.
- [x] Backend: AlertRules có prune; `is_watching` không còn nuốt sự kiện `compose-watch-ended`; cache digest registry có loại entry hết hạn; Volumes của project gọi dockerd một lần thay vì N+1; port-forward lỗi có thể Start lại; sweeper Gateway chỉ log khi lỗi đổi; kind history ghi file ngoài lock; `forget_cluster` xoá `api_failures`; log MCP không còn in hai lần; khoá chống bind trùng port MCP.
- [x] Frontend: ComposeProjectCard dùng memo, callback ổn định, chỉ nhận số liệu CPU/RAM thay vì cả bản đồ stats; output tiến trình gom theo animation frame; `listKindClusters` dùng chung một lần gọi (TTL 8s, xoá cache khi tạo hoặc xoá cluster); ClusterMonitor 6s → 12s; HealthDetails không chồng request; Dashboard không render khi cửa sổ ẩn; ConfigTab chỉ poll file khi tab đang mở; GatewayPage không probe lại mỗi lần render.
- [x] App ngốn 12–15% CPU khi idle trên Dashboard. Nguyên nhân: skeleton "Collecting samples…" của 3 biểu đồ nhấp nháy mãi khi không có container nào chạy (không bao giờ có mẫu stats), WebKitGTK vẽ lại cửa sổ 60 khung hình/giây. Tìm ra bằng diagnostic tạm `document.getAnimations()` (đã gỡ). Giờ hiện "No running containers" tĩnh; `Skeleton` có prop `pulse`. Bỏ luôn các chấm nhấp nháy vô hạn: Gateway "Active", Settings › Gateway, ClusterMonitor "ready", icon "watching" của Compose. Sau sửa: app 0,1%, webview 0%, dockerd 0,6% khi idle.
- [x] Đã kiểm tra: mọi `listen()` đều được huỷ đúng, kể cả khi unmount trước khi listen xong; xterm, CodeMirror và ResizeObserver được dọn; các store module-level đều có giới hạn.
- [ ] Còn lại (thấp): Dashboard vẫn render lại mỗi 2s khi đang hiển thị (nên tách chart thành component memo); MergedTab render mọi dòng vào DOM; `alertsByCluster` và `prefsByName` trên trang Kubernetes không bị cắt khi xoá cluster; vòng monitor vẫn gọi `containers/json` mỗi 2s (rẻ, có thể chuyển sang event stream).

## Builder — tab build image riêng (bắt đầu 2026-11-26)
Tab `Builder` trong nhóm WORKLOAD & STORAGE của sidebar. Nút Build ở trang Images giữ lại làm lối tắt sang tab này.
Quyết định của user:
- Engine: BuildKit qua `docker buildx` (app tự tải và cập nhật binary), lỗi thì quay về Docker API `/build`.
- Bố cục: thẻ build project full-width + drawer chi tiết, giống Compose.
- Chọn làm tất cả các mục dưới đây, chia 3 giai đoạn; xong và test giai đoạn này mới sang giai đoạn sau.

### B1 — Nền tảng
- [x] Tab Builder trên sidebar, lối tắt từ Images (nút Build mở dialog New project; `BuildImageModal.tsx` không còn dùng).
- [x] Cài và cập nhật `docker-buildx` (panel trong Settings như các binary khác). Đã chạy thật bộ cài: tải 0.39.1, kiểm checksum, cài vào `current/docker-config/cli-plugins/`.
- [x] Build project lưu được: context, Dockerfile, nhiều tag + mẫu tag (`{git-sha}`, `{git-branch}`, `{date}`, `{time}`, `{datetime}`, `{timestamp}`, `{project}`), build args, target, platform (chưa có ô nhập platform trên UI).
- [x] Tự nhận diện stage trong Dockerfile để chọn target.
- [x] Chạy build qua buildx (`--progress=rawjson`), fallback API `/build`; huỷ được. Login registry ghi vào DOCKER_CONFIG tạm theo từng build (0600), xoá sau build và khi khởi động.
- [x] Log dạng cây theo step (thời gian, CACHED, step lỗi tự mở) + terminal thô.
- [x] Build song song có giới hạn và hàng đợi (mặc định 2).
- [x] Lịch sử build: trạng thái, thời gian, tag, log, size; rebuild 1 click; so với lần thành công trước. Giữ 30 lần mỗi project, 300 tổng.
- [x] Badge trên sidebar (đang chạy / lỗi gần nhất), thông báo desktop khi xong hoặc lỗi.
- [x] (Làm sớm từ B3) MCP tools: `builder_list_projects`, `builder_save_project`, `builder_start` (có `wait`), `builder_status`, `builder_history`, `builder_logs`, `builder_cancel`.
- [x] Test live qua MCP trên app thật: classic (khi chưa có buildx) và BuildKit, 2 tag + `{git-sha}`, build có cache (3/4 step cached), build lỗi (lấy đúng thông báo lỗi và log), 3 build với giới hạn 2 (1 chờ), huỷ build đang chạy và build đang chờ, thư mục tạm được dọn.
- [x] Kiểm tra bằng mắt UI: tab Builder, card, drawer (cây step, History, Config), form, panel buildx trong Settings. Xem trong Chromium bằng frontend chạy với dữ liệu thật lấy qua MCP (mock `invoke`), vì trên Wayland công cụ tự động không chụp được cửa sổ WebKitGTK. Vẫn nên liếc lại một lần trên app thật. Còn 5 project thử (`bx test`, `bx fail`, `bx slow`, `bx bake`, `bx adv`) trỏ vào thư mục tạm, xoá được trên UI.
- [x] Nút Run cho image vừa build: nút Run trong run view phát event `hsx:run-image`, App mở RunContainerWizard với image điền sẵn và tên container lấy từ tên image (`initialImage`). Sửa kèm: wizard dùng `z-[60]` để nổi trên drawer Builder (trước đó bị drawer `z-50` che).

### B2 — Dockerfile và sau build
- [x] Trình soạn Dockerfile (tab Files trong drawer): tô màu, số dòng, lint kiểu hadolint ở backend (`dockerlint.rs`, khoảng 30 rule DL…), bấm vào lỗi để nhảy tới dòng, Ctrl+S, chống ghi đè khi file trên đĩa đổi. 7 template multi-stage (Node, Python, Go, Rust, Java, static nginx, .NET) kèm `.dockerignore`; cả 7 lint sạch.
- [x] Soạn `.dockerignore` (chip thêm nhanh), đo kích thước context khi bấm nút: tổng, file lớn nhất, thư mục cấp 1, cảnh báo khi thiếu `.dockerignore` hoặc > 100 MB.
- [x] Secrets (`--secret` từ file hoặc biến môi trường; chỉ lưu đường dẫn hoặc tên biến, không lưu giá trị) và `--ssh default`.
- [x] Tuỳ chọn nâng cao: network, add-host, label, shm-size, ulimit, cache-from/cache-to (có preset registry/local/inline), chọn builder, output load/push/OCI tar/docker tar.
- [x] Sau build: push sau khi build, `kind load` vào cluster, gắn image vào service Compose (sửa YAML dạng text, giữ comment), xem layer, quét Trivy. Có cả hành động tự động trong project và nút bấm tay trong run view.
- [x] Watch mode: inotify theo thư mục (bỏ `.git` và path bị ignore), debounce 300–60000 ms. Nếu đang build thì chờ build xong mới rebuild. Badge trên card.
- [x] Test live qua MCP: lint, argv nâng cao + secret file/env + label đúng trên image, gắn Compose, watch (2 lần ghi file ra 1 lần rebuild `trigger: watch`, post action chạy lại).
- [x] Sửa kèm: MCP HTTP trong app giờ nhận AppHandle (`OpsRegistry::app()`), nên thao tác qua MCP phát event lên UI như thao tác trên UI và bật watch ngay khi lưu.

### B3 — Nâng cao
- [x] Multi-platform: chip platform trên form báo native/emulated/thiếu theo binfmt. Panel Emulation đọc `/proc/sys/fs/binfmt_misc`.
  - Ghi chú: máy này **chưa có QEMU binfmt** (chỉ có `DOSWin`/wine, không tính). Build `RUN` cho arch khác cần root đăng ký binfmt; UI chỉ hiện lệnh để copy, không tự chạy.
- [x] Quản lý builder instance (tab Builders): list, tạo (driver docker-container, platform, driver-opt, use, bootstrap), use/stop/bootstrap/rm (không cho rm builder driver docker).
- [x] `docker-bake.hcl`: project kiểu Bake, nút Load targets, chọn target. Test live: build 2 target `app` và `dbg` ra đúng 2 tag. Context từ Git/URL (tắt editor, watch, bake).
- [x] Quét lỗ hổng bằng Trivy (tự tải ở Settings › Tools, kiểm checksum), dialog quét có log tiến trình, lọc theo mức độ, xuất SBOM CycloneDX/SPDX.
- [x] Build cache (tab Cache): đo dung lượng khi bấm nút (không poll), theo loại, record lớn nhất; prune theo preset tuổi/kích thước hoặc tuỳ chỉnh, có xác nhận; dọn image `<none>`.
- [x] MCP tools (đã làm ở B1) + `builder_lint`, `builder_context_size`, `builder_instances`, `builder_instance_create`, `builder_instance_action`, `builder_cache_usage`, `builder_cache_prune`, `builder_scan_image`, `builder_export_sbom`, `builder_install_trivy`.
- [x] Test live qua MCP trên app thật:
  - Cài Trivy 0.76.2 (kiểm checksum). Quét `bxtest/adv` (alpine 3.20.10): 2 lỗi HIGH ở `musl`/`musl-utils`, cả 2 có bản sửa. Xuất SBOM CycloneDX 1.7 (15 component) và SPDX 2.3 (16 package); đường dẫn tương đối và format lạ bị từ chối đúng.
  - Push lên registry local `127.0.0.1:5055` (registry thử đã xoá). `kind load` vào cluster thử `bxkind` (đã xoá cluster).
  - Builder docker-container: tạo + bootstrap (lần đầu kéo `moby/buildkit` mất ~9 phút vì mạng chậm), use, stop, bootstrap, rm. `rm` builder driver docker bị từ chối đúng. Action phá huỷ cần `confirm: true`.
  - Prune cache `until=1h`: trả về đúng số byte giảm trong usage.
- [x] Kiểm tra bằng mắt toàn bộ UI B2/B3 (cùng cách như B1): Files (editor, lint, templates, context size), Config (mọi section), run view + Run/Layers/Scan, tab Builders + Emulation, tab Cache (Measure chỉ gọi khi bấm, prune dialog), panel Trivy trong Settings › Tools. Không có animation lặp vô hạn. Sửa kèm: gợi ý cài Trivy trỏ đúng Settings › Tools.
- [x] Sửa kèm khi test live:
  - MCP HTTP: session `keep_alive` của rmcp mặc định 5 phút làm đứt tool chạy lâu (tạo cluster, bootstrap builder). Nâng lên 40 phút.
  - Push tới registry loopback (`localhost`, `127.*`, `::1`, `*.localhost`) không cần login đã lưu.
  - Trivy chạy với `--timeout 25m`. Lần quét đầu tải DB ~138 MiB từ `ghcr.io`; mạng chậm có thể mất lâu.
  - Project lưu trước B2 thiếu field mới: form tự điền mặc định (`withProjectDefaults`).
  - Panel Emulation không còn coi `DOSWin` (wine) là emulator QEMU.

## Rà soát ổn định, logic và bảo mật (2026-12-03, chưa commit)

Đã sửa (Rust 416 test pass, clippy và tsc sạch):
- **MCP (agent không tin cậy):** mọi tham số đường dẫn của tool đều qua `agent_path_args_refusal` (chặn `~/.ssh`, thư mục hệ thống…); `builder_save_project/start/context_size` kiểm tra path của project; `engine_set_config` đi qua `patch_config` (merge dưới khoá config, từ chối key lạ và key app quản lý như `registries`); output `container_logs`/`exec` bị cắt đuôi ở `MAX_TOOL_TEXT`. Đã smoke-test live qua stdio.
- **Kind:** `ClusterBusy` và snapshot `Busy` được giữ cùng lúc khi tạo/xoá cluster và thêm/xoá node; xoá cluster chỉ bỏ qua lỗi 404 và dọn addon state, prefs, kubeconfig, restart counter; auto-start khôi phục lại port-forward; snapshot kiểm tra tên cluster trong `meta.json`, ghi `meta.json` atomic, restore kiểm tra tar rỗng và image trước khi xoá.
- **Builder:** `write_json`/`save_state` trả lỗi thay vì nuốt; chặn build song song cùng project; trivy giới hạn report 64 MiB; file scan có hậu tố hash.
- **Ghi file:** temp riêng theo pid, 0600 khi tạo, fsync, dọn tmp khi rename lỗi (`config.rs`, `kind_access.rs`, `k8s_tools.rs`, `cli_bridge.rs`); cài compose/buildx đặt quyền thực thi trước khi rename và dọn staging.
- **Engine/Caddy:** `kill_stale` gửi đúng một SIGTERM cho dockerd (grace 45 giây); Caddy `stop()` gọi `/stop` rồi mới kill, có timeout.
- **CLI bridge:** bug thật: `docker` trên PATH là shim tự export `DOCKER_CONFIG` của engine, nên `docker context create/use/rm` ghi vào config của engine còn app đọc `~/.docker`; bridge không bao giờ áp dụng được và lỗi bị nuốt im lặng. Giờ context và `currentContext` được ghi thẳng vào file (không cần binary `docker`), có test. `apply_cli_bridge` lưu/xoá `cli_bridge_prev_context`, ghi log lỗi và được tuần tự hoá bằng mutex.
- **Frontend:** modal có Escape, focus trap, khôi phục focus, `role=dialog`; `refreshDashboardClusters` bỏ kết quả cũ; xoá cluster dọn alerts/prefs trong state trang; `create_volume` nhận `driver_opts`/`labels` tuỳ chọn.
- **Compose:** restore volume kiểm tra tar trước khi xoá dữ liệu.

Đợt 2 (2026-12-04, chưa commit) — các mục "còn lại" của đợt trên đã xử lý:
- **Timer khi cửa sổ ẩn:** hook mới `src/lib/useVisibleInterval.ts` (dừng khi ẩn, chạy bù ngay khi hiện lại) cho 4 timer đếm giờ (`BuildRunView`, `ComposeProgressPanel`, `BuildImageModal`, `BinaryUpdatePanel`). Các poll còn lại đã có guard `document.hidden` từ trước.
- **`ClusterMonitor`:** ngừng poll `kubectl` (3 lệnh mỗi 12s và poll theo tab mỗi 15s) khi cluster đang dừng; tự chạy lại khi cluster lên.
- **Dashboard:** `useMemo` cho danh sách container, chuỗi biểu đồ, segment disk; `DonutChart` là `React.memo`, nên không vẽ lại theo mỗi mẫu CPU 2 giây.
- **`containerStore`:** response `listContainers` gửi trước một tick và về sau tick không còn ghi đè danh sách mới hơn (`tickEpoch`).
- **`procutil::output_with_timeout`:** thread đọc pipe không còn bị `join` vô hạn khi process cháu giữ pipe sau khi lệnh đã thoát (grace 2s, giữ phần output đã đọc). Test mới.
- **`list_kind_clusters`:** cả lượt liệt kê có timeout 40s, không còn giữ lock chung vô hạn khi daemon treo.
- **`StepTracker`:** giới hạn mọi buffer (log chờ 20.000 dòng và báo số dòng bị bỏ, mỗi dòng 16 KiB, tail không có newline được flush, tối đa 200 warning). 3 test mới.
- **Thoát app:** process con đang chạy (`docker compose`, probe) được ghi nhận qua `procutil::track` và bị `terminate_tracked` (SIGTERM, rồi SIGKILL sau 3s) trước khi dừng engine. `EngineManager::drop` dùng cùng grace 45s như đường dừng chuẩn thay vì cắt ở 5s.
- **Gateway:** `update_gateway_routes` làm read-modify-write dưới config lock và tuần tự hoá cả bước reload Caddy. Sweeper xoá route mồ côi và `expose_ingress_host` không còn ghi đè route người dùng vừa lưu.

Chưa làm (thấp):
1. Gom focus-trap dialog thành hook dùng chung (hiện chỉ `ModalContext` có).
2. `ClusterMonitor` vẫn poll khi `clusterStats` chưa có (chưa biết trạng thái) — cố ý.
3. Chưa kiểm tra bằng mắt các thay đổi UI vì webview không đọc được qua agent-desktop.

## Ghi chú khác
- Node kind dừng với exit 137 khi tắt engine. Nên xem lại tín hiệu dừng (SIGRTMIN+3) và grace period.
- Follow-up: container publish port ngẫu nhiên hoặc ephemeral không tới được từ host (giới hạn của pasta).
- Repo chưa sạch `cargo fmt` từ trước (compose.rs, kind.rs…). Không format lại trong đợt này.
- Kubernetes Giai đoạn 1–5 đã xong (xem phần kiểm tra ở trên). Compose C3 đã làm; phần còn kiểm tra nằm cuối mục C3.
