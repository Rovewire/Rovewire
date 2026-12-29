import 'dart:math' as math;

import 'package:flutter/services.dart' show HardwareKeyboard;

import '../design/components.dart';
import 'catalog.dart';
import 'composer_data.dart';
import 'directory_panel.dart';
import 'panels.dart';

class ComposerBar extends StatelessWidget {
  const ComposerBar({
    super.key,
    required this.data,
    this.defaultEffort = '',
    required this.extent,
    required this.ready,
    required this.hasText,
    required this.command,
    required this.open,
    required this.onMenu,
    required this.onAttach,
    required this.onSend,
    required this.onStop,
    required this.attaching,
  });
  final ComposerData data;
  final String defaultEffort;
  final double extent;
  final bool ready, hasText, command, attaching;
  final PopupKind? open;
  final void Function(PopupKind kind) onMenu;
  final VoidCallback onAttach;
  final VoidCallback? onStop;
  final void Function(bool modified) onSend;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, box) {
      final t = context.rw;
      final width = box.maxWidth;
      final settings = data.settings;
      final compact = width < 457;
      final narrow = width < 614;
      final showAttach = data.policy.visible && !(width < 380 && data.running);
      final mode = data.sendMode ?? data.offeredMode;
      final alt = data.offeredAlternate;
      final send =
          !data.running ||
          (hasText && (mode != null || alt != null || command)) ||
          (!data.offersCancel && mode == null && alt == null);
      final switchSend =
          send && !command && mode != null && alt != null && mode != alt;
      const gap = 4.0;
      final mobile = MediaQuery.sizeOf(context).width <= 780;
      final size = math.max(12.0, t.uiSize - 1);
      final fixed =
          (showAttach ? 1 : 0) +
          (data.offersCancel ? 1 : 0) +
          (switchSend ? 1 : 0) +
          (send ? 1 : 0);
      final rail = (width - fixed * (extent + gap)).clamp(0.0, width);
      final roomy = rail >= 220;
      final level = settings.shownEffort.isNotEmpty
          ? settings.shownEffort
          : defaultEffort;
      final effort = effortLabel(level);
      final showPreset = !compact && roomy;
      final showMode = width >= 558 && roomy;
      final modelText = rail >= 150;
      Widget capsule(
        PopupKind kind,
        String hint,
        Widget icon,
        String text, {
        required double maxWidth,
        String suffix = '',
        bool showIcon = true,
        bool chevron = false,
        bool enabled = true,
      }) {
        final active = open == kind;
        final iconOnly = text.isEmpty;
        return Tooltip(
          message: hint,
          excludeFromSemantics: true,
          child: Semantics(
            label: hint,
            excludeSemantics: true,
            button: true,
            enabled: enabled,
            onTap: enabled ? () => onMenu(kind) : null,
            child: RwAction(
              radius: 12,
              onPressed: enabled ? () => onMenu(kind) : null,
              ripple: false,
              background: active ? t.active : null,
              foreground: active ? t.text : t.secondary,
              child: Container(
                height: extent,
                constraints: BoxConstraints(maxWidth: maxWidth),
                padding: EdgeInsets.symmetric(
                  horizontal: iconOnly
                      ? 0
                      : kind == PopupKind.models &&
                            narrow &&
                            (!compact || width < 380)
                      ? 4
                      : 7,
                ),
                child: iconOnly
                    ? SizedBox(width: 34, child: Center(child: icon))
                    : Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          if (showIcon) ...[
                            icon,
                            SizedBox(
                              width: narrow && kind == PopupKind.permissions
                                  ? 3
                                  : 5,
                            ),
                          ],
                          Flexible(
                            child: Text(
                              text,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: size,
                                fontWeight: FontWeight.w500,
                              ),
                            ),
                          ),
                          if (suffix.isNotEmpty) ...[
                            const SizedBox(width: 5),
                            ConstrainedBox(
                              constraints: BoxConstraints(
                                maxWidth: maxWidth * .35,
                              ),
                              child: Text(
                                suffix,
                                key: const ValueKey('model-effort'),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: size,
                                  fontWeight: FontWeight.w400,
                                  color: t.muted,
                                ),
                              ),
                            ),
                          ],
                          if (chevron) ...[
                            const SizedBox(width: 4),
                            Icon(
                              active
                                  ? LucideIcons.chevronUp
                                  : LucideIcons.chevronDown,
                              size: 15,
                            ),
                          ],
                        ],
                      ),
              ),
            ),
          ),
        );
      }

      final left = [
        if (showAttach)
          RwIconButton(
            icon: attaching ? LucideIcons.loaderCircle : LucideIcons.paperclip,
            tooltip: attaching
                ? '正在添加附件'
                : data.running
                ? '当前轮次结束后可添加附件'
                : !data.policy.canAdd
                ? '当前模型未启用图片输入'
                : '添加附件',
            extent: extent,
            size: 19,
            onPressed: ready && data.policy.canAdd && !data.running && !command
                ? onAttach
                : null,
          ),
        if (settings.hasPermissions)
          capsule(
            PopupKind.permissions,
            '权限预设 · ${settings.permissionName}',
            const Icon(LucideIcons.shield, size: 17),
            showPreset ? settings.permissionName : '',
            maxWidth: showPreset ? rail * .35 : extent,
            enabled: ready,
          ),
        if (settings.canSetMode)
          capsule(
            PopupKind.modes,
            '执行模式 · ${settings.modeName}',
            const Icon(LucideIcons.slidersHorizontal, size: 17),
            showMode ? settings.modeName : '',
            maxWidth: showMode ? rail * .22 : extent,
            enabled: ready,
          ),
      ];
      final right = [
        if (data.offersCancel)
          _Circle(
            tooltip: '停止当前生成',
            label: '停止',
            stop: true,
            extent: extent,
            onPressed: ready && data.canCancel ? onStop : null,
          ),
        if (switchSend)
          RwIconButton(
            icon: open == PopupKind.send
                ? LucideIcons.chevronDown
                : LucideIcons.chevronUp,
            tooltip: '发送方式',
            size: 15,
            extent: mobile ? extent : 34,
            onPressed: ready ? () => onMenu(PopupKind.send) : null,
          ),
        if (send)
          _Circle(
            tooltip: command
                ? '执行命令'
                : data.queueUnknown
                ? '排队消息暂不可用'
                : '${sendLabel(mode ?? alt ?? 'start')} (${mode == null && alt != null ? 'Ctrl + ' : ''}Enter)'
                      '${switchSend ? ' · ${sendLabel(alt)} (Ctrl + Enter)' : ''}',
            label: command ? '执行命令' : sendLabel(mode ?? alt ?? 'start'),
            extent: extent,
            onPressed:
                ready &&
                    (command ||
                        data.sendMode != null ||
                        data.modifiedMode != null)
                ? () => onSend(
                    data.sendMode == null ||
                        (switchSend &&
                            (HardwareKeyboard.instance.isControlPressed ||
                                HardwareKeyboard.instance.isMetaPressed)),
                  )
                : null,
          ),
      ];
      final content = Row(
        children: [
          for (final item in left) ...[item, SizedBox(width: gap)],
          Expanded(
            child: Align(
              alignment: Alignment.centerRight,
              child: !settings.showModel
                  ? const SizedBox.shrink()
                  : capsule(
                      PopupKind.models,
                      [
                        '模型 · ${settings.modelName}',
                        if (level.isNotEmpty)
                          level == 'default' ? '思考 提供商默认' : '思考 $effort',
                      ].join(' · '),
                      providerBadge(
                            context,
                            settings.model.provider,
                            toolbar: true,
                          ) ??
                          const Icon(LucideIcons.cpu, size: 15),
                      modelText ? settings.modelName : '',
                      suffix: modelText ? effort : '',
                      maxWidth: narrow ? math.max(96, rail * .55) : rail * .52,
                      showIcon: !compact,
                      chevron: settings.listModels,
                      enabled: ready && settings.listModels,
                    ),
            ),
          ),
          for (final (index, item) in right.indexed) ...[
            SizedBox(
              width: index == 0
                  ? (mobile ? 4 : 6)
                  : switchSend && index == right.length - 1
                  ? 3
                  : 4,
            ),
            item,
          ],
        ],
      );
      final minimum =
          (fixed +
              (settings.hasPermissions ? 1 : 0) +
              (settings.canSetMode ? 1 : 0) +
              (settings.showModel ? 1 : 0)) *
          (extent + gap + 1);
      return minimum <= width
          ? content
          : RwScrollView(
              reverse: true,
              scrollDirection: Axis.horizontal,
              child: SizedBox(width: minimum, child: content),
            );
    },
  );
}

class _Circle extends StatelessWidget {
  const _Circle({
    required this.tooltip,
    required this.label,
    required this.extent,
    required this.onPressed,
    this.stop = false,
  });
  final String tooltip, label;
  final double extent;
  final VoidCallback? onPressed;
  final bool stop;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final ink = stop ? t.l0 : t.accentInk;
    return Tooltip(
      message: tooltip,
      excludeFromSemantics: true,
      child: Semantics(
        label: label,
        child: RwAction(
          onPressed: onPressed,
          radius: extent / 2,
          background: stop ? t.text : t.accent,
          foreground: ink,
          rippleColor: ink.withValues(alpha: t.dark ? .12 : .08),
          child: SizedBox.square(
            dimension: extent,
            child: Center(
              child: stop
                  ? Container(
                      width: 11,
                      height: 11,
                      decoration: BoxDecoration(
                        color: ink,
                        borderRadius: BorderRadius.circular(2.5),
                      ),
                    )
                  : Icon(LucideIcons.arrowUp, size: 22, color: ink),
            ),
          ),
        ),
      ),
    );
  }
}
