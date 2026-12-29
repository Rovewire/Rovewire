import '../core/json.dart';

const _mib = 1024 * 1024;
const _imageTypes = {'image/png', 'image/jpeg', 'image/webp', 'image/gif'};

class ComposerAttachment {
  ComposerAttachment.fromJson(Json item)
    : id = string(item['resource_id']),
      available = (item['availability'] ?? 'available') == 'available',
      kind = string(item['kind']),
      mediaType = string(item['media_type']),
      bytes = int.tryParse('${item['bytes']}') ?? -1,
      _name = string(item['name'], string(item['filename']))
          .split(RegExp(r'[\\/]'))
          .last
          .replaceAll(RegExp(r'[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]'), '')
          .trim();

  final String id, kind, mediaType, _name;
  final int bytes;
  final bool available;

  String get name {
    if (!available || id.isEmpty) return '附件已失效，请移除后重新选择';
    if (_name.isNotEmpty) return _name;
    return kind == 'image' ? '图片' : '文件';
  }

  String get size => bytes < 0
      ? ''
      : bytes < 1024
      ? '$bytes B'
      : bytes < _mib
      ? '${(bytes / 1024).ceil()} KiB'
      : '${(bytes / _mib).toStringAsFixed(1)} MiB';
}

class AttachmentPolicy {
  AttachmentPolicy.fromSnapshot(Json policy, this.imageDisabled)
    : images = policy['images'] == true,
      files = policy['files'] == true,
      fileBytes = integer(policy['fileBytes'], 8 * _mib).clamp(0, 8 * _mib);

  final bool images, files, imageDisabled;
  final int fileBytes;

  bool get visible => files || images;
  bool get canAdd => files || (images && !imageDisabled);

  String? errorFor(List<ComposerAttachment> items) {
    if (items.length > 8) return '每轮最多 8 个附件，请减少选择。';
    final ids = <String>{};
    var total = 0;
    for (final file in items) {
      if (!file.available ||
          file.id.isEmpty ||
          file.bytes < 0 ||
          !ids.add(file.id)) {
        return '附件信息无效，请移除后重新选择。';
      }
      if (file.bytes > fileBytes) return '单个附件超过当前会话的大小上限。';
      total += file.bytes;
      if (file.kind == 'image' && _imageTypes.contains(file.mediaType)) {
        if (imageDisabled) return '当前模型未启用图片输入，请移除图片或切换模型。';
        if (!images) return '此会话不支持图片，请移除图片。';
      } else if (file.kind == 'file' &&
          file.mediaType == 'application/octet-stream') {
        if (!files) return '此会话不支持普通文件，请移除文件。';
      } else {
        return '附件类型无效，请重新选择。';
      }
    }
    if (total > 16 * _mib) return '附件合计超过 16 MiB，请减少选择。';
    return null;
  }
}
