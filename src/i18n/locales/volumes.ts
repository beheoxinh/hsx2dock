export const volumesEn = {
  "title": "Volumes",
  "subtitle": "Manage persistent storage volumes and host directory mountpoints",
  "searchPlaceholder": "Search volumes...",

  "sort.label": "Sort volumes",
  "sort.name": "name",
  "sort.size": "size",
  "sort.driver": "driver",
  "sort.inUse": "in use",

  "autoPrune.label": "Auto-clean Anonymous",
  "autoPrune.onTooltip": "Auto-clean anonymous volumes is ON (automatically removes unused anonymous volumes)",
  "autoPrune.offTooltip": "Auto-clean anonymous volumes is OFF (click to enable)",
  "autoPrune.cleanedTitle": "Auto-cleared Anonymous Volumes",
  "autoPrune.cleanedBodyOne": "Cleaned 1 unused anonymous volume",
  "autoPrune.cleanedBodyMany": "Cleaned {{count}} unused anonymous volumes",
  "autoPrune.enabledTitle": "Auto-clean Anonymous Enabled",
  "autoPrune.enabledBody": "Unused anonymous volumes will be cleaned automatically",
  "autoPrune.disabledTitle": "Auto-clean Anonymous Disabled",
  "autoPrune.disabledBody": "Automatic cleaning turned off",
  "autoPrune.updateFailed": "Failed to update setting",

  "prune.button": "Prune",
  "create.button": "Create Volume",

  "loadError.toastTitle": "Failed to load volumes",
  "loadError.inline": "Could not load volumes: {{error}}",

  "copyPath.toastTitle": "Path Copied",
  "copyPath.tooltip": "Copy mountpoint path",

  "create.failedTitle": "Create Volume Failed",

  "remove.confirmBody": "Are you sure you want to remove volume '{{name}}'?",
  "remove.confirmTitle": "Remove Volume",
  "remove.failedTitle": "Remove Volume Failed",
  "remove.forceBody": "{{error}}\n\nForce removal can break containers that mount this volume and deletes its data. Remove it anyway?",
  "remove.forceTitle": "Force Remove Volume",

  "prune.confirmBody": "Prune all unused Docker volumes?{{hint}}",
  "prune.confirmSizeHint": "\n\nTotal size of all volumes (including in-use): {{size}}. Only unused volumes are removed.",
  "prune.confirmTitle": "Prune Volumes",
  "prune.doneTitle": "Volumes Pruned",
  "prune.doneBody": "Pruned {{count}} unused volumes.",
  "prune.errorTitle": "Prune Error",

  "badge.inUse": "in use",
  "badge.isolated": "isolated",
  "badge.kind": "kind",
  "badge.partial": "partial",
  "badge.partialTooltip": "Size is incomplete: {{count}} subtrees skipped due to restricted permissions",

  "actions.protectedTooltip": "Managed by kind — remove the cluster in Kubernetes",
  "actions.removeTooltip": "Remove Volume",

  "empty.title": "No volumes found",
  "empty.subtitle": "Create a named volume for persistent container data",

  "createModal.title": "Create Volume",
  "createModal.nameLabel": "Volume Name *",
  "createModal.namePlaceholder": "e.g. pg_data, app_uploads",
  "createModal.driverLabel": "Driver",
} as const;

export const volumesVi: Record<keyof typeof volumesEn, string> = {
  "title": "Volumes",
  "subtitle": "Quản lý Volume lưu trữ bền vững và điểm gắn kết thư mục trên máy chủ",
  "searchPlaceholder": "Tìm kiếm Volume...",

  "sort.label": "Sắp xếp Volume",
  "sort.name": "tên",
  "sort.size": "kích thước",
  "sort.driver": "driver",
  "sort.inUse": "đang dùng",

  "autoPrune.label": "Tự dọn ẩn danh",
  "autoPrune.onTooltip": "Tự động dọn Volume ẩn danh đang BẬT (tự động xóa các Volume ẩn danh không dùng tới)",
  "autoPrune.offTooltip": "Tự động dọn Volume ẩn danh đang TẮT (nhấn để bật)",
  "autoPrune.cleanedTitle": "Đã tự động dọn Volume ẩn danh",
  "autoPrune.cleanedBodyOne": "Đã dọn 1 Volume ẩn danh không sử dụng",
  "autoPrune.cleanedBodyMany": "Đã dọn {{count}} Volume ẩn danh không sử dụng",
  "autoPrune.enabledTitle": "Đã bật tự động dọn Volume ẩn danh",
  "autoPrune.enabledBody": "Các Volume ẩn danh không sử dụng sẽ được tự động dọn dẹp",
  "autoPrune.disabledTitle": "Đã tắt tự động dọn Volume ẩn danh",
  "autoPrune.disabledBody": "Đã tắt tính năng tự động dọn dẹp",
  "autoPrune.updateFailed": "Không thể cập nhật cài đặt",

  "prune.button": "Dọn dẹp",
  "create.button": "Tạo Volume",

  "loadError.toastTitle": "Không thể tải danh sách Volume",
  "loadError.inline": "Không thể tải danh sách Volume: {{error}}",

  "copyPath.toastTitle": "Đã sao chép đường dẫn",
  "copyPath.tooltip": "Sao chép đường dẫn Mountpoint",

  "create.failedTitle": "Tạo Volume thất bại",

  "remove.confirmBody": "Bạn có chắc muốn xóa Volume '{{name}}' không?",
  "remove.confirmTitle": "Xóa Volume",
  "remove.failedTitle": "Xóa Volume thất bại",
  "remove.forceBody": "{{error}}\n\nXóa bắt buộc có thể làm hỏng các Container đang gắn Volume này và xóa toàn bộ dữ liệu bên trong. Vẫn tiếp tục xóa?",
  "remove.forceTitle": "Xóa bắt buộc Volume",

  "prune.confirmBody": "Dọn dẹp toàn bộ Docker Volume không sử dụng?{{hint}}",
  "prune.confirmSizeHint": "\n\nTổng dung lượng tất cả Volume (bao gồm đang dùng): {{size}}. Chỉ các Volume không sử dụng mới bị xóa.",
  "prune.confirmTitle": "Dọn dẹp Volumes",
  "prune.doneTitle": "Đã dọn dẹp Volumes",
  "prune.doneBody": "Đã xóa {{count}} Volume không sử dụng.",
  "prune.errorTitle": "Lỗi dọn dẹp",

  "badge.inUse": "đang dùng",
  "badge.isolated": "độc lập",
  "badge.kind": "kind",
  "badge.partial": "một phần",
  "badge.partialTooltip": "Dung lượng chưa đầy đủ: đã bỏ qua {{count}} thư mục con do giới hạn quyền truy cập",

  "actions.protectedTooltip": "Được quản lý bởi Kind — hãy xóa Cluster trong trang Kubernetes",
  "actions.removeTooltip": "Xóa Volume",

  "empty.title": "Không tìm thấy Volume nào",
  "empty.subtitle": "Tạo một Volume có tên để lưu trữ dữ liệu bền vững cho Container",

  "createModal.title": "Tạo Volume",
  "createModal.nameLabel": "Tên Volume *",
  "createModal.namePlaceholder": "vd: pg_data, app_uploads",
  "createModal.driverLabel": "Driver",
};
