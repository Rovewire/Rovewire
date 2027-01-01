/// Wire values are decoded at the edge of each feature, before building widgets.
typedef Json = Map<String, dynamic>;

Json object(Object? value) => value is Json ? value : const {};
List<Json> objects(Object? value) => value is List<Json>
    ? value
    : value is List
    ? value.whereType<Json>().toList(growable: false)
    : const [];
String string(Object? value, [String fallback = '']) =>
    value is String ? value : fallback;
int integer(Object? value, [int fallback = 0]) =>
    value is int ? value : fallback;
List<String> strings(Object? value) => value is List
    ? value.whereType<String>().toList(growable: false)
    : const [];

/// A reference to a remote session must match that device's own grant.
List<Json> remotePeers(Json lan) {
  final candidates = lan['peers'] is List
      ? objects(lan['peers'])
      : [object(lan['peer'])];
  return [
    for (final p in candidates)
      if ((p['canControl'] ?? (p['role'] == 'controller')) == true &&
          string(p['id']).isNotEmpty)
        {...p, 'workspaces': p['remoteWorkspaces'] ?? p['workspaces']},
  ];
}

Json remotePeer(Json lan, String device) =>
    remotePeers(lan).where((p) => p['id'] == device).singleOrNull ?? const {};

/// Identity components can contain punctuation, so concatenation needs escaping.
String identity(Iterable<String> parts) =>
    parts.map(Uri.encodeComponent).join('/');
