export const networksEn = {
  "title": "Networks",
  "subtitle": "Configure software bridges, subnets, and container network topologies",
  "searchPlaceholder": "Search networks...",

  "sort.label": "Sort networks",
  "sort.name": "name",
  "sort.driver": "driver",
  "sort.subnet": "subnet",

  "prune.button": "Prune",
  "create.button": "Create Network",

  "loadError.toastTitle": "Failed to load networks",
  "loadError.inline": "Could not load networks: {{error}}",

  "validation.title": "Validation Error",
  "validation.subnetRequired": "A subnet (e.g. 172.28.0.0/16) is required when specifying a gateway.",

  "create.failedTitle": "Create Network Failed",

  "remove.confirmBody": "Are you sure you want to remove network '{{name}}'?",
  "remove.confirmTitle": "Remove Network",
  "remove.failedTitle": "Remove Network Failed",

  "prune.confirmBody": "Are you sure you want to prune all unused Docker networks?",
  "prune.confirmTitle": "Prune Networks",
  "prune.doneTitle": "Networks Pruned",
  "prune.doneBody": "Pruned {{count}} networks.",
  "prune.errorTitle": "Prune Error",

  "badge.kind": "kind",
  "badge.system": "system",
  "subnetPrefix": "Subnet: {{subnet}}",
  "gatewayPrefix": "Gateway: {{gateway}}",
  "actions.removeTooltip": "Remove Network",

  "empty.title": "No networks found",

  "createModal.title": "Create Network",
  "createModal.nameLabel": "Network Name *",
  "createModal.namePlaceholder": "e.g. app-tier, internal-db",
  "createModal.driverLabel": "Driver",
  "createModal.driverBridge": "Bridge (Default)",
  "createModal.driverMacvlan": "Macvlan",
  "createModal.driverIpvlan": "IPvlan",
  "createModal.driverOverlay": "Overlay",
  "createModal.subnetLabel": "Subnet (Optional)",
  "createModal.subnetPlaceholder": "e.g. 172.28.0.0/16",
  "createModal.gatewayLabel": "Gateway (Optional)",
  "createModal.gatewayPlaceholder": "e.g. 172.28.0.1",
  "createModal.gatewayHint": "A subnet is required when specifying a gateway.",
  "createModal.internal": "Internal (restrict external access)",
  "createModal.attachable": "Attachable (allow manual container attachment)",
} as const;

export const networksVi: Record<keyof typeof networksEn, string> = {
  "title": "Networks",
  "subtitle": "Cấu hình Bridge, Subnet và cấu trúc mạng cho Container",
  "searchPlaceholder": "Tìm kiếm Network...",

  "sort.label": "Sắp xếp Network",
  "sort.name": "tên",
  "sort.driver": "driver",
  "sort.subnet": "subnet",

  "prune.button": "Dọn dẹp",
  "create.button": "Tạo Network",

  "loadError.toastTitle": "Không thể tải danh sách Network",
  "loadError.inline": "Không thể tải danh sách Network: {{error}}",

  "validation.title": "Lỗi dữ liệu nhập",
  "validation.subnetRequired": "Cần nhập Subnet (vd: 172.28.0.0/16) khi chỉ định Gateway.",

  "create.failedTitle": "Tạo Network thất bại",

  "remove.confirmBody": "Bạn có chắc muốn xóa Network '{{name}}' không?",
  "remove.confirmTitle": "Xóa Network",
  "remove.failedTitle": "Xóa Network thất bại",

  "prune.confirmBody": "Bạn có chắc muốn dọn dẹp toàn bộ Docker Network không sử dụng không?",
  "prune.confirmTitle": "Dọn dẹp Networks",
  "prune.doneTitle": "Đã dọn dẹp Networks",
  "prune.doneBody": "Đã xóa {{count}} Network.",
  "prune.errorTitle": "Lỗi dọn dẹp",

  "badge.kind": "kind",
  "badge.system": "hệ thống",
  "subnetPrefix": "Subnet: {{subnet}}",
  "gatewayPrefix": "Gateway: {{gateway}}",
  "actions.removeTooltip": "Xóa Network",

  "empty.title": "Không tìm thấy Network nào",

  "createModal.title": "Tạo Network",
  "createModal.nameLabel": "Tên Network *",
  "createModal.namePlaceholder": "vd: app-tier, internal-db",
  "createModal.driverLabel": "Driver",
  "createModal.driverBridge": "Bridge (Mặc định)",
  "createModal.driverMacvlan": "Macvlan",
  "createModal.driverIpvlan": "IPvlan",
  "createModal.driverOverlay": "Overlay",
  "createModal.subnetLabel": "Subnet (Tùy chọn)",
  "createModal.subnetPlaceholder": "vd: 172.28.0.0/16",
  "createModal.gatewayLabel": "Gateway (Tùy chọn)",
  "createModal.gatewayPlaceholder": "vd: 172.28.0.1",
  "createModal.gatewayHint": "Cần nhập Subnet khi chỉ định Gateway.",
  "createModal.internal": "Internal (hạn chế truy cập ra bên ngoài)",
  "createModal.attachable": "Attachable (cho phép gắn Container thủ công)",
};
