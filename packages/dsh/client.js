window.__ModuleLoader__.load({
  id: '@pa-imgateway/dsh',
  factory: require => {
    const { createElement: h } = require('react')
    const { attentionRowsSlot, ownerRows, SettingRow, useOwnerForm } = require('@pa-ui/dsh')
    const id = 'pa-imgateway'
    const inject = ['slots', 'configForms']
    const rules = [['externalMail', '对外发邮件'], ['submitForm', '提交网页表单'], ['browserLogin', '浏览器登录'], ['deleteFile', '删除文件']]

    function apply(ctx) {
      const form = ctx.configForms.get(id)
      function Approvals() {
        const { value, disabled, error, write } = useOwnerForm(form)
        return h('div', null, h(SettingRow, { title: '这些事先问你', stacked: true },
          h('label', null, h('input', { type: 'checkbox', checked: true, disabled: true }), '付款（固定）'),
          ...rules.map(([key, label]) => h('label', { key }, h('input', {
            type: 'checkbox', checked: value?.approval?.rules?.[key] ?? key !== 'deleteFile', disabled,
            onChange: event => write(['approval', 'rules', key], event.target.checked),
          }), label)),
        ), error && h('p', { className: 'pa-error', role: 'alert' }, error))
      }
      ctx.effect(() => ownerRows(ctx, id, attentionRowsSlot, Approvals, 20))
    }
    return { apply, inject }
  },
})
